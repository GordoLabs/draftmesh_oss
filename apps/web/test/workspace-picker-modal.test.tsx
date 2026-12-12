// @vitest-environment jsdom
//
// The header workspace button + the SWITCHER it opens (#406 Phase 2).
//
// Phase 2 shrank this surface to one job. It is a popover anchored under the
// header button holding a search field and the workspace rows.
//
// Covered:
//   1. The header button labels itself "Open workspace" until a workspace is
//      selected, then the selected folder's name; clicking it opens the
//      switcher, and choosing a row selects AND closes.
//   2. Escape and a backdrop click both close without selecting.
//   3. The search field filters rows by name.
//   4. The switcher carries no administration control at all, and the current
//      row is the marked one.
//   5. There is no footer: no "Manage workspaces…" and no "Add a folder…".
//   6. None of the DAEMON-only affordances render. (The "New workspace"
//      create form, ADR-018, is covered in cloud-workspace-create.test.tsx.)
//   7. The create form offers no Memory kind, and the switcher has no
//      "Shared with me" section and no billing door.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  installConsoleTokenSpy,
  workspacesResponse,
  docsPageResponse,
  cloudSessionResponse,
  identityResponse,
  marker,
  wsSummary,
} from "./helpers";
import { openWorkspacePicker } from "./shell-test-utils";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { WorkspacePickerModal } from "../src/ui/workspace-picker-modal";
import { createWorkspacesStore } from "../src/workspaces/workspaces-store";
import type { CloudWorkspaceCreator } from "../src/workspaces/cloud-workspace-create";

const WS_A = wsSummary({ ws: "01WSPICK00000000000000AA", path: "/Users/maya/alpha" });
const WS_B = wsSummary({ ws: "01WSPICK00000000000000BB", path: "/Users/maya/beta" });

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

/** Click the row whose text contains `name` inside the switcher's listbox. */
async function clickWorkspaceRow(name: string): Promise<void> {
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox)
      .getAllByRole("option")
      .find((o) => (o.textContent ?? "").includes(name));
    if (!option) throw new Error(`no workspace option for ${name}`);
    const btn = option.querySelector("button");
    if (!btn) throw new Error("no option button");
    fireEvent.click(btn);
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// 1: open, label, select-and-close
// ---------------------------------------------------------------------------

describe("header workspace button opens the switcher", () => {
  it("labels itself 'Open workspace' until a selection, then the folder name; selecting closes it", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const routes: RequestHandler[] = [
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () => docsPageResponse([], null)),
      http.get(`*/v1/workspaces/${WS_B.ws}/docs`, () => docsPageResponse([], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS_A, WS_B])),
      http.get("*/v1/info", () => infoResponse()),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));

    const trigger = await screen.findByTestId("header-workspace-trigger");
    expect(trigger.textContent).toContain("Open workspace");
    expect(screen.getByRole("heading", { level: 1, name: /^DraftMesh$/ })).toBeTruthy();
    expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    // Nothing until the button is clicked.
    expect(screen.queryByRole("listbox", { name: "Workspaces" })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();

    await act(async () => {
      fireEvent.click(trigger);
    });
    const dialog = await screen.findByRole("dialog", { name: "Switch workspace" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(within(dialog).getByRole("listbox", { name: "Workspaces" })).toBeTruthy();
    // The search field is the head, and it takes focus: finding a workspace is
    // the one thing you came here to do.
    const search = within(dialog).getByRole("textbox", { name: "Find a workspace" });
    await waitFor(() => expect(document.activeElement).toBe(search));

    await act(async () => {
      await clickWorkspaceRow("beta");
    });

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Switch workspace" })).toBeNull();
    });
    expect(screen.queryByRole("listbox", { name: "Workspaces" })).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    await waitFor(() => {
      expect(screen.getByTestId("header-workspace-trigger").textContent).toContain("beta");
    });
    expect(screen.getByRole("region", { name: "Files" })).toBeTruthy();
    const appHeading = screen.getByRole("heading", { level: 1, name: /^DraftMesh$/ });
    expect(appHeading.textContent).not.toContain("device-1");

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// 2: dismissal paths
// ---------------------------------------------------------------------------

describe("the switcher dismisses without selecting", () => {
  it("Escape closes it and leaves the selection untouched", async () => {
    // Two rows: a boot listing only one opens it by itself (#447), and the
    // point here is that NOTHING selected stays nothing selected.
    const routes: RequestHandler[] = [
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () => docsPageResponse([], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS_A, WS_B])),
      http.get("*/v1/info", () => infoResponse()),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));

    await openWorkspacePicker();
    const dialog = await screen.findByRole("dialog", { name: "Switch workspace" });
    expect(screen.getByTestId("header-workspace-trigger").getAttribute("aria-expanded")).toBe("true");
    await act(async () => {
      fireEvent.keyDown(dialog, { key: "Escape" });
    });

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Switch workspace" })).toBeNull();
    });
    expect(screen.getByTestId("header-workspace-trigger").textContent).toContain(
      "Open workspace"
    );
    expect(screen.getByTestId("header-workspace-trigger").getAttribute("aria-expanded")).toBe("false");
  });

  it("a backdrop click closes it", async () => {
    const routes: RequestHandler[] = [
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () => docsPageResponse([], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS_A])),
      http.get("*/v1/info", () => infoResponse()),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));

    await openWorkspacePicker();
    const dialog = await screen.findByRole("dialog", { name: "Switch workspace" });
    const backdrop = dialog.parentElement!;
    await act(async () => {
      fireEvent.click(backdrop);
    });

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Switch workspace" })).toBeNull();
    });
    expect(screen.getByTestId("header-workspace-trigger").getAttribute("aria-expanded")).toBe("false");
  });
});

// ---------------------------------------------------------------------------
// 3 + 4: search, and what a switcher row is allowed to carry
// ---------------------------------------------------------------------------

describe("the switcher only switches", () => {
  it("filters rows by name from the search field", async () => {
    const routes: RequestHandler[] = [
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () => docsPageResponse([], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS_A, WS_B])),
      http.get("*/v1/info", () => infoResponse()),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));

    const listbox = await openWorkspacePicker();
    expect(within(listbox).getAllByRole("option")).toHaveLength(2);

    await act(async () => {
      fireEvent.change(screen.getByRole("textbox", { name: "Find a workspace" }), {
        target: { value: "bet" },
      });
    });

    await waitFor(() => {
      const options = screen.getAllByRole("option");
      expect(options).toHaveLength(1);
      expect(options[0]!.textContent).toContain("beta");
    });

    // A search that matches nothing says so rather than showing an empty box.
    await act(async () => {
      fireEvent.change(screen.getByRole("textbox", { name: "Find a workspace" }), {
        target: { value: "zzz" },
      });
    });
    expect(await screen.findByText("No workspaces match that search.")).toBeTruthy();
  });

  it("carries no sync toggle, no unregister and no kind word, and marks the current row", async () => {
    const routes: RequestHandler[] = [
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () => docsPageResponse([], null)),
      http.get(`*/v1/workspaces/${WS_B.ws}/docs`, () => docsPageResponse([], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS_A, { ...WS_B, kind: "project" }])),
      http.get("*/v1/info", () => infoResponse()),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));

    await act(async () => {
      await clickWorkspaceRow("alpha");
    });

    const listbox = await openWorkspacePicker();
    const options = within(listbox).getAllByRole("option");
    expect(options.filter((o) => o.getAttribute("aria-selected") === "true")).toHaveLength(1);
    expect(
      options.find((o) => o.getAttribute("aria-selected") === "true")!.textContent
    ).toContain("alpha");

    expect(screen.queryByRole("button", { name: /^Sync for / })).toBeNull();
    expect(screen.queryByRole("switch", { name: /^Sync for / })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Unregister / })).toBeNull();
    expect(within(listbox).queryByText("Project")).toBeNull();
    expect(within(listbox).queryByText("Not chosen")).toBeNull();
    expect(screen.queryByRole("group", { name: "Filter by kind" })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 5: the footer
// ---------------------------------------------------------------------------

describe("the switcher's footer", () => {
  it("is absent — there is no Manage page door or folder registration", async () => {
    const CLOUD_WS = wsSummary({
      ws: "01WSPICKCLOUD000000000BB",
      path: "/srv/draftmesh/alpha",
      state: "synced",
      syncEnabled: true,
    });
    const fetchFn = mswFetch(
      http.get("*/v1/info", () => infoResponse()),
      http.get("*/v1/cloud/session", () => cloudSessionResponse(false, "cloud")),
      http.get("*/v1/auth/me", () =>
        new Response(JSON.stringify({ signedIn: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      ),
      http.get(`*/v1/workspaces/${CLOUD_WS.ws}/docs`, () => docsPageResponse([], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([CLOUD_WS]))
    );
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      fetchFn(new URL(String(input), "http://127.0.0.1:4545").toString(), init)
    );

    await renderAndSettle(storeWith(fetchFn as unknown as typeof fetch));

    await openWorkspacePicker();
    expect(screen.queryByRole("button", { name: "Manage workspaces…" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add a folder…" })).toBeNull();

    vi.unstubAllGlobals();
  });
});

describe("cloud host: the switcher offers no daemon-only affordances", () => {
  it("shows the workspace list but no register field, no sync toggle, and no unregister control", async () => {
    const CLOUD_WS = wsSummary({
      ws: "01WSPICKCLOUD000000000AA",
      path: "/srv/draftmesh/alpha",
      state: "synced",
      syncEnabled: true,
    });

    const fetchFn = mswFetch(
      http.get("*/v1/info", () => infoResponse()),
      http.get("*/v1/cloud/session", () => cloudSessionResponse(false, "cloud")),
      http.get("*/v1/auth/me", () =>
        new Response(JSON.stringify({ signedIn: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      ),
      http.get(`*/v1/workspaces/${CLOUD_WS.ws}/docs`, () => docsPageResponse([], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([CLOUD_WS]))
    );
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      fetchFn(new URL(String(input), "http://127.0.0.1:4545").toString(), init)
    );

    await renderAndSettle(storeWith(fetchFn as unknown as typeof fetch));

    const listbox = await openWorkspacePicker();
    expect(within(listbox).getAllByRole("option")).toHaveLength(1);

    // Every daemon-only affordance is absent.
    expect(screen.queryByRole("textbox", { name: "Workspace folder path" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Register" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Sync for / })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Unregister / })).toBeNull();

    // No hosted-account copy rides under the rows.
    expect(screen.queryByText(/hosted account/)).toBeNull();

    vi.unstubAllGlobals();
  });
});

// ---------------------------------------------------------------------------
// #406 Phase 2 (A7): the two numbers the switcher prints
//
// (a) "N waiting" on the CURRENT row. The board puts it there, the prop chain
//     was built for it — and the shell never passed the count, so the chip was
//     dead code beside a header badge that showed the same number two
//     centimetres away.
// (b) "All workspaces · N" names the REGISTRY. The list it is a heading for is
//     the search-filtered one, so counting that made the heading agree with
//     whatever the search happened to be hiding.
// ---------------------------------------------------------------------------

describe("the switcher's counts", () => {
  const WS_C = wsSummary({ ws: "01WSPICK00000000000000CC", path: "/Users/maya/gamma" });

  function json(body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  it("prints the waiting count on the row you are in, and on no other", async () => {
    // Crosses the wire, so the marker must satisfy `parseAnnotation` — the
    // `marker()` fixture carries the required `spliceByteOffset`.
    const assigned = marker({
      id: "m-assigned",
      author: "Dana Whitfield",
      anchor: "a passage",
      assignedTo: { name: "Maya", principalId: "p-maya" },
    });
    const routes: RequestHandler[] = [
      // Only the open sweep: `?status=resolved&type=question` falls through to
      // DEFAULT_HANDLERS' 501, as the old prefix guard answered it.
      http.get(`*/v1/workspaces/${WS_A.ws}/markers`, ({ request }) =>
        new URL(request.url).searchParams.get("status") === "open"
          ? json({ items: [{ docPath: "overview.md", marker: assigned }] })
          : undefined
      ),
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () => docsPageResponse([], null)),
      http.get(`*/v1/workspaces/${WS_B.ws}/docs`, () => docsPageResponse([], null)),
      http.get("*/v1/identity", () => identityResponse({ principalId: "p-maya", displayName: "Maya" })),
      http.get("*/v1/workspaces", () => workspacesResponse([WS_A, WS_B])),
      http.get("*/v1/info", () => infoResponse()),
    ];

    window.history.pushState(null, "", `/?openWs=${WS_A.ws}`);
    try {
      await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
      // The header badge is the same sweep's number — wait for it, so the
      // assertion below is about the SWITCHER rather than about timing.
      await screen.findByTestId("header-notifications-badge");

      const listbox = await openWorkspacePicker();
      const rows = within(listbox).getAllByRole("option");
      const alpha = rows.filter((o) => (o.textContent ?? "").includes("alpha"));
      const beta = rows.filter((o) => (o.textContent ?? "").includes("beta"));
      expect(alpha.length).toBeGreaterThan(0);
      expect(alpha.some((o) => (o.textContent ?? "").includes("1 waiting"))).toBe(true);
      // Never on a row you are not in: the sweep is one workspace at a time,
      // so a count there would be a number about the wrong folder.
      expect(beta.some((o) => (o.textContent ?? "").includes("waiting"))).toBe(false);
    } finally {
      window.history.pushState(null, "", "/");
    }
  });

  it("counts the whole registry in 'All workspaces · N', not the search result", async () => {
    const routes: RequestHandler[] = [
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () => docsPageResponse([], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS_A, WS_B, WS_C])),
      http.get("*/v1/info", () => infoResponse()),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));

    const listbox = await openWorkspacePicker();
    expect(within(listbox).getAllByRole("option")).toHaveLength(3);
    expect(within(listbox).getByText("All workspaces · 3")).toBeTruthy();

    await act(async () => {
      fireEvent.change(screen.getByRole("textbox", { name: "Find a workspace" }), {
        target: { value: "bet" },
      });
    });

    await waitFor(() => {
      expect(screen.getAllByRole("option")).toHaveLength(1);
    });
    // One row showing, three registered — and the heading says three, which is
    // how a person knows the search is hiding two.
    expect(screen.getByText("All workspaces · 3")).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// 7: OSS trim — no Memory kind on the create form, no "Shared with me"
// section, no billing door. Rendered directly: these are the modal's own
// props and markup, independent of the shell that mounts it.
// ---------------------------------------------------------------------------

describe("the switcher on an OSS server", () => {
  function pickerStore(rows: ReturnType<typeof wsSummary>[]) {
    return createWorkspacesStore({ request: async () => workspacesResponse(rows) });
  }
  const creator: CloudWorkspaceCreator = {
    create: vi.fn(async () => ({ ok: false as const, failure: { kind: "unreachable" as const } })),
    uploadDoc: vi.fn(async () => ({ ok: false as const, failure: { kind: "unreachable" as const } })),
  };

  it("offers the four kinds and no Memory kind, and has no Shared with me section", async () => {
    const store = pickerStore([
      WS_A,
      wsSummary({ ws: "01WSPICKSHARED0000000000CC", path: "Team notes", access: "shared", workspaceCapability: "view" }),
    ]);
    await store.load();
    render(
      <WorkspacePickerModal
        workspacesStore={store}
        selectedWs={null}
        cloudCreator={creator}
        onSelectWs={() => undefined}
        onClose={() => undefined}
        cloudCreateVisible
      />
    );
    const kinds = screen.getByRole("group", { name: "Workspace type" });
    const kindNames = within(kinds).getAllByRole("button").map((b) => b.textContent ?? "");
    expect(kindNames).toHaveLength(4);
    expect(kindNames.some((name) => name.includes("Project"))).toBe(true);
    expect(kindNames.some((name) => name.includes("Skill"))).toBe(true);
    expect(kindNames.some((name) => name.includes("Dashboard"))).toBe(true);
    expect(kindNames.some((name) => name.includes("Prototype"))).toBe(true);
    expect(within(kinds).queryByRole("button", { name: /Memory/ })).toBeNull();
    expect(screen.queryByText(/Shared with (me|you)/)).toBeNull();
    expect(screen.queryByLabelText(/Part of/)).toBeNull();
    // The limited row is still listed, with its capability.
    expect(screen.getByText("View only")).toBeTruthy();
  });

  it("shows no create form when cloudCreateVisible is false", async () => {
    const store = pickerStore([WS_A]);
    await store.load();
    render(
      <WorkspacePickerModal
        workspacesStore={store}
        selectedWs={null}
        cloudCreator={creator}
        onSelectWs={() => undefined}
        onClose={() => undefined}
        cloudCreateVisible={false}
      />
    );
    expect(screen.queryByRole("textbox", { name: "Workspace name" })).toBeNull();
    expect(screen.queryByRole("button", { name: "New workspace" })).toBeNull();
  });

  it("renders a refused create's envelope message verbatim, with no link beside it", async () => {
    const store = pickerStore([WS_A]);
    await store.load();
    const refusing: CloudWorkspaceCreator = {
      create: vi.fn(async () => ({
        ok: false as const,
        failure: {
          kind: "envelope" as const,
          envelope: { code: "forbidden" as const, action: "forbidden" as const, message: "You can't create workspaces here.", retryable: false },
        },
      })),
      uploadDoc: creator.uploadDoc,
    };
    render(
      <WorkspacePickerModal
        workspacesStore={store}
        selectedWs={null}
        cloudCreator={refusing}
        onSelectWs={() => undefined}
        onClose={() => undefined}
        cloudCreateVisible
      />
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Workspace name" }), { target: { value: "Plans" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("You can't create workspaces here.");
    expect(within(alert).queryByRole("link")).toBeNull();
    expect(refusing.create).toHaveBeenCalledWith("Plans", undefined, { kind: "project" });
  });
});

// ---------------------------------------------------------------------------
// "Store in": the create form's datastore select (Settings → Storage).
// ---------------------------------------------------------------------------

describe("the create form's Store in select", () => {
  const DS_DEFAULT = { id: "default", name: "Default", kind: "file" as const, durable: true, label: "file:data", builtin: true, createdAt: null };
  const DS_TEAM = { id: "ds1", name: "Team bucket", kind: "s3" as const, durable: true, label: "s3://team", builtin: false, createdAt: 10 };
  const creator: CloudWorkspaceCreator = {
    create: vi.fn(async () => ({ ok: false as const, failure: { kind: "unreachable" as const } })),
    uploadDoc: vi.fn(async () => ({ ok: false as const, failure: { kind: "unreachable" as const } })),
  };

  async function renderModal(
    listDatastores: () => Promise<Array<typeof DS_DEFAULT | typeof DS_TEAM> | null>,
    mode: "switch" | "create" = "switch"
  ) {
    const store = createWorkspacesStore({ request: async () => workspacesResponse([WS_A]) });
    await store.load();
    render(
      <WorkspacePickerModal
        workspacesStore={store}
        selectedWs={null}
        cloudCreator={creator}
        onSelectWs={() => undefined}
        onClose={() => undefined}
        cloudCreateVisible
        listDatastores={listDatastores}
        mode={mode}
      />
    );
  }

  it("switch mode: not fetched when the switcher opens; on focus, shown with two entries", async () => {
    const list = vi.fn(async () => [DS_DEFAULT, DS_TEAM]);
    await renderModal(list);
    expect(list).not.toHaveBeenCalled();
    await act(async () => {
      screen.getByRole("textbox", { name: "Workspace name" }).focus();
    });
    expect(list).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("combobox", { name: "Store in" })).toBeTruthy();
  });

  it.each([
    ["one entry", [DS_DEFAULT]],
    ["an unreadable list", null],
  ])("hidden with %s", async (_label, value) => {
    const list = vi.fn(async () => value);
    await renderModal(list);
    await act(async () => {
      screen.getByRole("textbox", { name: "Workspace name" }).focus();
    });
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("combobox", { name: "Store in" })).toBeNull();
  });

  it("create mode: the dialog's own focus fetches the list", async () => {
    const list = vi.fn(async () => [DS_DEFAULT, DS_TEAM]);
    await renderModal(list, "create");
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("combobox", { name: "Store in" })).toBeTruthy();
  });

  it("a failed create whose list re-read also fails keeps the pick: the retry still targets it", async () => {
    vi.mocked(creator.create).mockClear();
    // First read: Default + Team. The re-read after the failed create cannot be read (null).
    const list = vi.fn<() => Promise<Array<typeof DS_DEFAULT | typeof DS_TEAM> | null>>()
      .mockResolvedValueOnce([DS_DEFAULT, DS_TEAM])
      .mockResolvedValue(null);
    await renderModal(list);
    const nameField = screen.getByRole("textbox", { name: "Workspace name" });
    await act(async () => {
      nameField.focus();
    });
    const select = await screen.findByRole("combobox", { name: "Store in" });
    fireEvent.change(select, { target: { value: DS_TEAM.id } });
    fireEvent.change(nameField, { target: { value: "Plans" } });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Create" }));
    });
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole("button", { name: "Create" })).toBeTruthy());

    const shown = screen.getByRole("combobox", { name: "Store in" }) as HTMLSelectElement;
    expect(shown.value).toBe(DS_TEAM.id);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Create" }));
    });
    await waitFor(() => expect(creator.create).toHaveBeenCalledTimes(2));
    const calls = vi.mocked(creator.create).mock.calls;
    expect(calls[0]?.[2]).toMatchObject({ datastore: DS_TEAM.id });
    expect(calls[1]?.[2]).toMatchObject({ datastore: DS_TEAM.id });
    expect(screen.getByRole("combobox", { name: "Store in" })).toBeTruthy();
  });
});
