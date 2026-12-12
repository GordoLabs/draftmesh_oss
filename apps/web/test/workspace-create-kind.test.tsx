// @vitest-environment jsdom
//
// Issue #257 (D3), create half: the kind chooser on the cloud host's "New
// workspace" form carries the kind on the create body, and the kind's
// scaffold is written as ORDINARY document creates — data.json before
// index.html for a dashboard, a SKILL.md whose frontmatter the skill check
// would accept for a skill.
//
// The route-mock scaffolding is cloud-workspace-create.test.tsx's, verbatim
// in shape: the cloud host is what the picker's create form needs.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  cloudSessionResponse,
  docSaveResponse,
  docsPageResponse,
  identityResponse,
  infoResponse,
  stubProvider,
  workspacesResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";

const NEW_WS = "01CLOUDKIND000000000000A";
const NEW_SUMMARY = wsSummary({
  ws: NEW_WS,
  path: "/srv/draftmesh/brand-voice",
  state: "synced",
  syncEnabled: true,
  kind: "skill",
});

function stubGlobalFetch(fetchFn: ReturnType<typeof vi.fn<typeof fetch>>): void {
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    fetchFn(new URL(String(input), "http://127.0.0.1:4545").toString(), init)
  );
}

/** The cloud shell's mount probes. Handlers declared earlier win, so callers put overrides first. */
function cloudRoutes(): RequestHandler[] {
  return [
    http.get("*/v1/info", () => infoResponse()),
    http.get("*/v1/cloud/session", () => cloudSessionResponse(false, "cloud")),
    http.get("*/v1/auth/me", () =>
      new Response(
        JSON.stringify({
          signedIn: true,
          user: { id: "user_1", email: "maya@example.com", name: "Maya R" },
          organizationId: "org_test_default",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    ),
    http.get("*/v1/identity", () => identityResponse()),
  ];
}

function creatorRoutes(): RequestHandler[] {
  return [
    http.get(`*/v1/workspaces/${NEW_WS}/docs`, () => docsPageResponse([], null)),
    // Every scaffold the kinds below write, each on its own exact path.
    ...["SKILL.md", "data.json", "index.html"].map((file) =>
      http.put(`*/v1/workspaces/${NEW_WS}/docs/${file}`, () => docSaveResponse("v1"))
    ),
    http.get("*/v1/workspaces", () => workspacesResponse([NEW_SUMMARY])),
    http.post("*/v1/workspaces", () =>
      new Response(JSON.stringify(NEW_SUMMARY), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    ),
    ...cloudRoutes(),
  ];
}

function recordedCalls(
  fetchFn: ReturnType<typeof vi.fn<typeof fetch>>
): Array<{ method: string; path: string; body: string | null }> {
  return fetchFn.mock.calls.map((call) => {
    const input = call[0] as RequestInfo | URL;
    const init = call[1] as RequestInit | undefined;
    const req = input instanceof Request ? input : null;
    const url = new URL(req ? req.url : String(input));
    return {
      method: (req?.method ?? init?.method ?? "GET").toUpperCase(),
      path: url.pathname,
      body: typeof init?.body === "string" ? init.body : null,
    };
  });
}

/** Every document PUT, in order: `{ path, content }`. */
function writtenDocs(
  fetchFn: ReturnType<typeof vi.fn<typeof fetch>>
): Array<{ path: string; content: string }> {
  return recordedCalls(fetchFn)
    .filter((c) => c.method === "PUT" && c.path.includes("/docs/"))
    .map((c) => ({
      path: decodeURIComponent(c.path.split("/docs/")[1] ?? ""),
      content: String(JSON.parse(String(c.body)).content),
    }));
}

async function renderApp(fetchFn: ReturnType<typeof vi.fn<typeof fetch>>): Promise<void> {
  stubGlobalFetch(fetchFn);
  const store: ConnectionStore = createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn: fetchFn as unknown as typeof fetch,
  });
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
}

/** The kind chooser's own card — scoped, since "Projects 3" is also a button. */
function kindCard(label: string): HTMLElement {
  const chooser = screen.getByRole("group", { name: "Workspace type" });
  return within(chooser).getByRole("button", { name: new RegExp(`^${label}`) });
}

async function createWithKind(kindLabel: string, name: string): Promise<void> {
  fireEvent.click(await screen.findByTestId("header-workspace-trigger"));
  await screen.findByRole("dialog");
  const field = await screen.findByRole("textbox", { name: "Workspace name" });
  await act(async () => {
    fireEvent.change(field, { target: { value: name } });
  });
  await act(async () => {
    fireEvent.click(screen.getByText("More workspace types"));
  });
  await act(async () => {
    fireEvent.click(kindCard(kindLabel));
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("new workspace: kind and scaffold (issue #257 D3)", () => {
  it("posts the kind and writes SKILL.md with a valid slug", async () => {
    const fetchFn = mswFetch(...creatorRoutes());
    await renderApp(fetchFn);

    await createWithKind("Skill", "Brand Voice");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    const post = recordedCalls(fetchFn).find(
      (c) => c.method === "POST" && c.path === "/v1/workspaces"
    );
    expect(JSON.parse(String(post?.body))).toEqual({ name: "Brand Voice", kind: "skill" });

    const docs = writtenDocs(fetchFn);
    expect(docs.map((d) => d.path)).toEqual(["SKILL.md"]);
    expect(docs[0]?.content).toContain("name: brand-voice");
    expect(docs[0]?.content.startsWith("---\n")).toBe(true);
  });

  it("writes a dashboard's data.json before its index.html", async () => {
    const fetchFn = mswFetch(...creatorRoutes());
    await renderApp(fetchFn);

    await createWithKind("Dashboard", "Pricing model");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    expect(writtenDocs(fetchFn).map((d) => d.path)).toEqual(["data.json", "index.html"]);
  });

  it("defaults to Project, hides the specialist chooser, and omits scaffold filenames", async () => {
    const fetchFn = mswFetch(...creatorRoutes());
    await renderApp(fetchFn);

    fireEvent.click(await screen.findByTestId("header-workspace-trigger"));
    await screen.findByRole("dialog");
    expect(screen.getAllByText("Project").length).toBeGreaterThan(0);
    expect(screen.getByRole("group", { name: "Workspace type" }).closest("details")?.hasAttribute("open")).toBe(false);
    expect(screen.queryByText(/Creates:/)).toBeNull();

    const field = await screen.findByRole("textbox", { name: "Workspace name" });
    await act(async () => {
      fireEvent.change(field, { target: { value: "Anything" } });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Create" }));
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(writtenDocs(fetchFn)).toEqual([]);
    const post = recordedCalls(fetchFn).find(
      (call) => call.method === "POST" && call.path === "/v1/workspaces"
    );
    expect(JSON.parse(String(post?.body))).toEqual({ name: "Anything", kind: "project" });
  });
});

// ---------------------------------------------------------------------------
// Issue #531: "Create a workspace" opens a dialog named for it.
// ---------------------------------------------------------------------------

/** An account with no workspaces yet. `auth` picks the `/v1/auth/me` answer ("local": provider `none`). */
function firstRunRoutes(auth: "signed-in" | "local" | "signed-out", post: () => Response): RequestHandler[] {
  return [
    http.get("*/v1/workspaces", () => workspacesResponse([])),
    http.post("*/v1/workspaces", post),
    // The create dialog focuses its form, which reads the datastore list: only the built-in.
    http.get(
      "*/v1/instance/datastores",
      () =>
        new Response(
          JSON.stringify({
            datastores: [
              { id: "default", name: "Default", kind: "file", durable: true, label: "file:data", builtin: true, createdAt: null },
            ],
            manageable: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
    ),
    http.get("*/v1/auth/me", () =>
      auth === "local"
        ? new Response(JSON.stringify({ code: "not_found" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          })
        : new Response(
            JSON.stringify(
              auth === "signed-out"
                ? { signedIn: false }
                : {
                    signedIn: true,
                    user: { id: "user_1", email: "maya@example.com", name: "Maya R" },
                    organizationId: "install_test",
                    organizationName: null,
                  }
            ),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
    ),
    ...cloudRoutes(),
  ];
}

async function openCreateFromHome(): Promise<HTMLElement> {
  const buttons = await screen.findAllByRole("button", { name: "Create a workspace" });
  await act(async () => {
    fireEvent.click(buttons[0]!);
  });
  return screen.findByRole("dialog", { name: "New workspace" });
}

async function submitCreate(name: string): Promise<void> {
  const field = await screen.findByRole("textbox", { name: "Workspace name" });
  await act(async () => {
    fireEvent.change(field, { target: { value: name } });
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
  });
}

describe("\"Create a workspace\" opens a create dialog (issue #531)", () => {
  it("names the dialog New workspace, focuses the name field, and the header still switches", async () => {
    const fetchFn = mswFetch(...firstRunRoutes("signed-in", () => workspacesResponse([])));
    await renderApp(fetchFn);

    const dialog = await openCreateFromHome();
    expect(screen.queryByRole("dialog", { name: "Switch workspace" })).toBeNull();
    // The create form, not the switcher: no search field in it.
    expect(within(dialog).queryByRole("textbox", { name: "Find a workspace" })).toBeNull();
    const nameField = within(dialog).getByRole("textbox", { name: "Workspace name" });
    await waitFor(() => {
      expect(document.activeElement).toBe(nameField);
    });

    // Close it, then open from the header: no stale create mode.
    await act(async () => {
      fireEvent.keyDown(dialog, { key: "Escape" });
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await act(async () => {
      fireEvent.click(await screen.findByTestId("header-workspace-trigger"));
    });
    const switcher = await screen.findByRole("dialog", { name: "Switch workspace" });
    expect(within(switcher).getByRole("textbox", { name: "Find a workspace" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "New workspace" })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Who is offered the switcher's "New workspace" form: someone is here — a
// signed-in member, or the local owner under provider `none`.
// ---------------------------------------------------------------------------

describe("the switcher's New workspace form", () => {
  const EXISTING_WS = wsSummary({
    ws: "01LOCALOWNERCREATE00000A",
    path: "/srv/draftmesh/notes",
    state: "synced",
    syncEnabled: true,
  });

  async function openSwitcher(): Promise<HTMLElement> {
    fireEvent.click(await screen.findByTestId("header-workspace-trigger"));
    return screen.findByRole("dialog", { name: "Switch workspace" });
  }

  it("the local owner (/v1/auth/me 404) gets the form, and Create posts the workspace", async () => {
    const post = vi.fn(() => new Response(JSON.stringify(NEW_SUMMARY), { status: 200, headers: { "Content-Type": "application/json" } }));
    const fetchFn = mswFetch(
      http.get("*/v1/workspaces", () => workspacesResponse([EXISTING_WS])),
      http.get(`*/v1/workspaces/${NEW_WS}/docs`, () => docsPageResponse([], null)),
      ...firstRunRoutes("local", post)
    );
    await renderApp(fetchFn);
    // The form follows the session probe: wait for it to have been answered.
    await waitFor(() =>
      expect(fetchFn.mock.calls.some(([input]) => String(input).includes("/v1/auth/me"))).toBe(true)
    );

    const switcher = await openSwitcher();
    expect(await within(switcher).findByRole("textbox", { name: "Workspace name" })).toBeTruthy();
    await submitCreate("Second");
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  });

  it("a session provider with nobody signed in gets no form", async () => {
    const fetchFn = mswFetch(
      http.get("*/v1/workspaces", () => workspacesResponse([EXISTING_WS])),
      ...firstRunRoutes("signed-out", () => workspacesResponse([]))
    );
    await renderApp(fetchFn);
    await waitFor(() =>
      expect(fetchFn.mock.calls.some(([input]) => String(input).includes("/v1/auth/me"))).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const switcher = await openSwitcher();
    expect(within(switcher).getByRole("textbox", { name: "Find a workspace" })).toBeTruthy();
    expect(within(switcher).queryByRole("textbox", { name: "Workspace name" })).toBeNull();
  });
});
