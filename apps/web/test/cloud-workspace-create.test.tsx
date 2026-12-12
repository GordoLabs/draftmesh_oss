// @vitest-environment jsdom
//
// ADR-018: the cloud host's "New workspace" form in the picker modal.
//
// Covered:
//   1. Name only → POST /v1/workspaces carries the name and default Project
//      reloads, the new workspace is selected, and the modal closes.
//   2. A picked folder auto-fills the name from the top-level folder, uploads
//      only .md/.html files (dot-prefixed segments skipped) with the top-level
//      folder segment stripped from each doc path, in order.
//   3. Browser creation never asks for or sends a local filesystem path.
//   4. A create failure renders the envelope message VERBATIM and stays open.
//   5. One file's save failing does not abort the rest: the other files still
//      upload, the failure list is shown, and the modal stays open until Done.
//   6. Local host: the section is absent.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docSaveResponse,
  cloudSessionResponse,
  identityResponse,
  wsSummary,
} from "./helpers";
import { openWorkspacePicker } from "./shell-test-utils";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { MAX_SEED_UPLOADS, planSeedUploads } from "../src/ui/workspace-picker-modal";

const NEW_WS = "01CLOUDCREATE0000000000A";
const NEW_SUMMARY = wsSummary({
  ws: NEW_WS,
  path: "/srv/draftmesh/notes",
  state: "synced",
  syncEnabled: true,
});

type RouteMap = RequestHandler[];

/** One PUT per seeded document: exact paths, so each upload is declared. */
function docPuts(paths: string[], resolver: () => Response | Promise<Response>): RouteMap {
  return paths.map((p) => http.put(`*/v1/workspaces/${NEW_WS}/docs/${p}`, resolver));
}

const createdResponse = () =>
  new Response(JSON.stringify(NEW_SUMMARY), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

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

/**
 * The host-kind probe (GET /v1/cloud/session → host:"cloud") is what puts the
 * shell on the cloud branch; /v1/auth/me is the session probe the cloud header
 * makes. Both are routed through the SAME fetch mock, including the shell's
 * same-origin global fetch (see stubGlobalFetch).
 */
function cloudRoutes(extra: RouteMap): RouteMap {
  return [
    ...extra,
    http.get("*/v1/info", () => infoResponse()),
    http.get("*/v1/cloud/session", () => cloudSessionResponse(false, "cloud")),
    http.get(
      "*/v1/auth/me",
      () =>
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

function stubGlobalFetch(fetchFn: ReturnType<typeof vi.fn<typeof fetch>>): void {
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    fetchFn(new URL(String(input), "http://127.0.0.1:4545").toString(), init)
  );
}

/**
 * A File as the folder picker hands it back: `webkitRelativePath` is rooted at
 * the chosen folder and is NOT settable through the constructor, so it is
 * defined onto the instance. `text()` is defined only when this jsdom's Blob
 * doesn't supply it.
 */
function seedFile(relativePath: string, content: string): File {
  const name = relativePath.split("/").pop() ?? relativePath;
  const file = new File([content], name, { type: "text/plain" });
  Object.defineProperty(file, "webkitRelativePath", { value: relativePath });
  if (typeof (file as { text?: unknown }).text !== "function") {
    Object.defineProperty(file, "text", { value: async () => content });
  }
  return file;
}

/** Drive the hidden folder input with a FileList-alike, as a real pick would. */
async function pickFolder(files: File[]): Promise<void> {
  const input = screen.getByTestId("cloud-workspace-folder-input") as HTMLInputElement;
  const fileList = {
    ...files,
    length: files.length,
    item: (i: number) => files[i] ?? null,
  } as unknown as FileList;
  Object.defineProperty(input, "files", { value: fileList, configurable: true });
  await act(async () => {
    fireEvent.change(input);
  });
}

/** Every request the mock saw, as `{ method, path }`. */
function recordedCalls(
  fetchFn: ReturnType<typeof vi.fn<typeof fetch>>
): Array<{ method: string; path: string; body: string | null }> {
  return fetchFn.mock.calls.map((call) => {
    const input = call[0] as RequestInfo | URL;
    const init = call[1] as RequestInit | undefined;
    const req = input instanceof Request ? input : null;
    const url = new URL(req ? req.url : String(input));
    const method = (req?.method ?? init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : null;
    return { method, path: url.pathname, body };
  });
}

function uploadedPaths(fetchFn: ReturnType<typeof vi.fn<typeof fetch>>): string[] {
  return recordedCalls(fetchFn)
    .filter((c) => c.method === "PUT" && c.path.includes("/docs/"))
    .map((c) => decodeURIComponent(c.path.split("/docs/")[1] ?? ""));
}

function createPost(
  fetchFn: ReturnType<typeof vi.fn<typeof fetch>>
): { method: string; path: string; body: string | null } | undefined {
  return recordedCalls(fetchFn).find((c) => c.method === "POST" && c.path === "/v1/workspaces");
}

/**
 * Open the picker without waiting for its listbox — an account with zero
 * workspaces renders the empty state instead, and the create form is exactly
 * what that account needs. (openWorkspacePicker waits for the listbox, so it
 * only serves the tests whose list is non-empty.)
 */
async function openPickerDialog(): Promise<HTMLElement> {
  const existing = screen.queryByRole("dialog");
  if (existing !== null) return existing;
  fireEvent.click(await screen.findByTestId("header-workspace-trigger"));
  return await screen.findByRole("dialog");
}

/** Open the picker and fill the cloud form's name field. */
async function openFormAndTypeName(name: string): Promise<void> {
  await openPickerDialog();
  const field = await screen.findByRole("textbox", { name: "Workspace name" });
  await act(async () => {
    fireEvent.change(field, { target: { value: name } });
  });
}

async function clickCreate(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// 1: name only
// ---------------------------------------------------------------------------

describe("cloud host: create a workspace by name", () => {
  it("posts exactly { name }, reloads the list, selects the new workspace, and closes", async () => {
    let listCalls = 0;
    const fetchFn = mswFetch(
      ...cloudRoutes([
        http.get(`*/v1/workspaces/${NEW_WS}/docs`, () => docsPageResponse([], null)),
        http.get("*/v1/workspaces", () => {
          listCalls++;
          return workspacesResponse(listCalls === 1 ? [] : [NEW_SUMMARY]);
        }),
        http.post("*/v1/workspaces", createdResponse),
      ])
    );
    stubGlobalFetch(fetchFn);
    await renderAndSettle(storeWith(fetchFn as unknown as typeof fetch));

    await openFormAndTypeName("notes");
    await clickCreate();

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    const post = createPost(fetchFn);
    expect(post).toBeDefined();
    expect(JSON.parse(String(post!.body))).toEqual({ name: "notes", kind: "project" });

    // No folder was picked — nothing was uploaded.
    expect(uploadedPaths(fetchFn)).toEqual([]);
    // The list was reloaded and the new workspace selected.
    expect(listCalls).toBeGreaterThanOrEqual(2);
    await waitFor(() => {
      expect(screen.getByTestId("header-workspace-trigger").textContent).toContain("notes");
    });
  });

  it("trims the name and omits the browser-only local origin path", async () => {
    const fetchFn = mswFetch(
      ...cloudRoutes([
        http.get(`*/v1/workspaces/${NEW_WS}/docs`, () => docsPageResponse([], null)),
        http.get("*/v1/workspaces", () => workspacesResponse([NEW_SUMMARY])),
        http.post("*/v1/workspaces", createdResponse),
      ])
    );
    stubGlobalFetch(fetchFn);
    await renderAndSettle(storeWith(fetchFn as unknown as typeof fetch));

    await openFormAndTypeName("  notes  ");
    expect(screen.queryByRole("textbox", { name: "Sync to this folder on my computer" })).toBeNull();
    await clickCreate();

    await waitFor(() => {
      expect(createPost(fetchFn)).toBeDefined();
    });
    expect(JSON.parse(String(createPost(fetchFn)!.body))).toEqual({
      name: "notes",
      kind: "project",
    });
  });
});

// ---------------------------------------------------------------------------
// 1b: "Store in" — the named datastores (Settings → Storage)
// ---------------------------------------------------------------------------

const DS_DEFAULT = { id: "default", name: "Default", kind: "file", durable: true, label: "file:data", builtin: true, createdAt: null };
const DS_TEAM = { id: "ds1", name: "Team bucket", kind: "s3", durable: true, label: "s3://team", builtin: false, createdAt: 10 };

function datastoresRoute(resolver: () => Response): RouteMap {
  return [http.get("*/v1/instance/datastores", resolver)];
}

const datastoresJson = (datastores: unknown[]) => () =>
  new Response(JSON.stringify({ datastores, manageable: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

function datastoreGets(fetchFn: ReturnType<typeof vi.fn<typeof fetch>>): number {
  return recordedCalls(fetchFn).filter((c) => c.method === "GET" && c.path === "/v1/instance/datastores").length;
}

/** Open the picker, focus the name field (the list's lazy trigger), and type. */
async function openFocusAndTypeName(name: string): Promise<void> {
  await openPickerDialog();
  const field = await screen.findByRole("textbox", { name: "Workspace name" });
  await act(async () => {
    field.focus();
  });
  await act(async () => {
    fireEvent.change(field, { target: { value: name } });
  });
}

describe("cloud host: create in a named datastore", () => {
  async function setup(resolver: () => Response) {
    const fetchFn = mswFetch(
      ...cloudRoutes([
        ...datastoresRoute(resolver),
        http.get(`*/v1/workspaces/${NEW_WS}/docs`, () => docsPageResponse([], null)),
        http.get("*/v1/workspaces", () => workspacesResponse([NEW_SUMMARY])),
        http.post("*/v1/workspaces", createdResponse),
      ])
    );
    stubGlobalFetch(fetchFn);
    await renderAndSettle(storeWith(fetchFn as unknown as typeof fetch));
    return fetchFn;
  }

  it("does not fetch the list until the form is used, then offers Store in and sends the chosen id", async () => {
    const fetchFn = await setup(datastoresJson([DS_DEFAULT, DS_TEAM]));
    await openPickerDialog();
    expect(datastoreGets(fetchFn)).toBe(0);

    await openFocusAndTypeName("notes");
    const select = (await screen.findByRole("combobox", { name: "Store in" })) as HTMLSelectElement;
    expect(select.value).toBe("default");
    expect([...select.options].map((o) => o.textContent)).toEqual(["Default", "Team bucket"]);
    await act(async () => {
      fireEvent.change(select, { target: { value: "ds1" } });
    });
    await clickCreate();

    await waitFor(() => expect(createPost(fetchFn)).toBeDefined());
    expect(JSON.parse(String(createPost(fetchFn)!.body))).toEqual({ name: "notes", kind: "project", datastore: "ds1" });
  });

  it("leaves datastore out when the built-in default stays picked", async () => {
    const fetchFn = await setup(datastoresJson([DS_DEFAULT, DS_TEAM]));
    await openFocusAndTypeName("notes");
    await screen.findByRole("combobox", { name: "Store in" });
    await clickCreate();
    await waitFor(() => expect(createPost(fetchFn)).toBeDefined());
    expect(JSON.parse(String(createPost(fetchFn)!.body))).toEqual({ name: "notes", kind: "project" });
  });

  it("shows no Store in with only the built-in datastore", async () => {
    const fetchFn = await setup(datastoresJson([DS_DEFAULT]));
    await openFocusAndTypeName("notes");
    await waitFor(() => expect(datastoreGets(fetchFn)).toBe(1));
    expect(screen.queryByRole("combobox", { name: "Store in" })).toBeNull();
  });

  it("a failed list hides Store in and creation still works", async () => {
    const fetchFn = await setup(
      () => new Response(JSON.stringify({ oops: true }), { status: 500, headers: { "Content-Type": "application/json" } })
    );
    await openFocusAndTypeName("notes");
    await waitFor(() => expect(datastoreGets(fetchFn)).toBe(1));
    expect(screen.queryByRole("combobox", { name: "Store in" })).toBeNull();
    await clickCreate();
    await waitFor(() => expect(createPost(fetchFn)).toBeDefined());
    expect(JSON.parse(String(createPost(fetchFn)!.body))).toEqual({ name: "notes", kind: "project" });
  });

  it("a removed datastore: shows the server's detail and re-reads the list", async () => {
    let gets = 0;
    const fetchFn = mswFetch(
      ...cloudRoutes([
        http.get("*/v1/instance/datastores", () => {
          gets++;
          return datastoresJson(gets === 1 ? [DS_DEFAULT, DS_TEAM] : [DS_DEFAULT])();
        }),
        http.get("*/v1/workspaces", () => workspacesResponse([NEW_SUMMARY])),
        http.post(
          "*/v1/workspaces",
          () =>
            new Response(
              JSON.stringify({
                code: "bad_request",
                action: "fix_request",
                message: "The request was not valid.",
                retryable: false,
                detail: "That datastore no longer exists; pick another.",
              }),
              { status: 400, headers: { "Content-Type": "application/json" } }
            )
        ),
      ])
    );
    stubGlobalFetch(fetchFn);
    await renderAndSettle(storeWith(fetchFn as unknown as typeof fetch));
    await openFocusAndTypeName("notes");
    const select = await screen.findByRole("combobox", { name: "Store in" });
    await act(async () => {
      fireEvent.change(select, { target: { value: "ds1" } });
    });
    await clickCreate();
    await waitFor(() => expect(screen.getByText("That datastore no longer exists; pick another.")).toBeTruthy());
    await waitFor(() => expect(gets).toBe(2));
    // The fresh list has only the built-in: the select is gone.
    await waitFor(() => expect(screen.queryByRole("combobox", { name: "Store in" })).toBeNull());
  });
});

// ---------------------------------------------------------------------------
// 2: seeding from a picked folder
// ---------------------------------------------------------------------------

describe("cloud host: seed a new workspace from a picked folder", () => {
  it("auto-fills the name, uploads only .md/.html with the folder segment stripped, in order", async () => {
    const fetchFn = mswFetch(
      ...cloudRoutes([
        http.get(`*/v1/workspaces/${NEW_WS}/docs`, () => docsPageResponse([], null)),
        ...docPuts(["a.md", "sub/b.html", "README.MD"], () => docSaveResponse("v1")),
        http.get("*/v1/workspaces", () => workspacesResponse([NEW_SUMMARY])),
        http.post("*/v1/workspaces", createdResponse),
      ])
    );
    stubGlobalFetch(fetchFn);
    await renderAndSettle(storeWith(fetchFn as unknown as typeof fetch));

    await openWorkspacePicker();
    await pickFolder([
      seedFile("notes/a.md", "# A"),
      seedFile("notes/sub/b.html", "<p>B</p>"),
      seedFile("notes/image.png", "binary"),
      seedFile("notes/.git/config", "gitconfig"),
      seedFile("notes/.obsidian/workspace.md", "# hidden"),
      seedFile("notes/README.MD", "# upper"),
    ]);

    // The untouched name field took the top-level folder's name.
    const nameField = screen.getByRole("textbox", { name: "Workspace name" }) as HTMLInputElement;
    expect(nameField.value).toBe("notes");
    // ...and the picker summarised what will be uploaded.
    expect(screen.getByText("3 documents from notes")).toBeTruthy();

    await clickCreate();

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // Exactly the seedable files, folder segment stripped, in picked order.
    expect(uploadedPaths(fetchFn)).toEqual(["a.md", "sub/b.html", "README.MD"]);
    // Each upload used the create token (empty base version).
    const puts = recordedCalls(fetchFn).filter(
      (c) => c.method === "PUT" && c.path.includes("/docs/")
    );
    expect(puts.map((c) => JSON.parse(String(c.body)))).toEqual([
      { content: "# A", baseVersionId: "" },
      { content: "<p>B</p>", baseVersionId: "" },
      { content: "# upper", baseVersionId: "" },
    ]);
  });

  it("reports upload progress while the files are going up", async () => {
    // Hold the FIRST upload open so the progress line can be observed.
    let releaseFirst: (() => void) | null = null;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let putCalls = 0;

    const fetchFn = mswFetch(
      ...cloudRoutes([
        http.get(`*/v1/workspaces/${NEW_WS}/docs`, () => docsPageResponse([], null)),
        ...docPuts(["a.md", "b.md", "c.md"], async () => {
          putCalls++;
          if (putCalls === 1) await firstHeld;
          return docSaveResponse("v1");
        }),
        http.get("*/v1/workspaces", () => workspacesResponse([NEW_SUMMARY])),
        http.post("*/v1/workspaces", createdResponse),
      ])
    );
    stubGlobalFetch(fetchFn);
    await renderAndSettle(storeWith(fetchFn as unknown as typeof fetch));

    await openWorkspacePicker();
    await pickFolder([
      seedFile("notes/a.md", "# A"),
      seedFile("notes/b.md", "# B"),
      seedFile("notes/c.md", "# C"),
    ]);
    // Deliberately NOT wrapped in act(): the submit parks on the first PUT, so
    // an awaited act() would deadlock. React's act warning is the acceptable
    // cost of observing a mid-flight state.
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    // Scoped to the dialog: the list already holds one workspace at boot, so
    // the shell opens it (#447) and its landing page carries a status of its
    // own ("No documents yet").
    const status = await within(screen.getByRole("dialog")).findByRole("status");
    expect(status.textContent).toBe("Uploading 1 of 3…");

    await act(async () => {
      releaseFirst!();
      await firstHeld;
      // Let the remaining two uploads and the close run to completion.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(uploadedPaths(fetchFn)).toEqual(["a.md", "b.md", "c.md"]);
  });

  it("opens the hidden folder input from the 'Choose folder…' button", async () => {
    const fetchFn = mswFetch(
      ...cloudRoutes([
        http.get(`*/v1/workspaces/${NEW_WS}/docs`, () => docsPageResponse([], null)),
        http.get("*/v1/workspaces", () => workspacesResponse([NEW_SUMMARY])),
      ])
    );
    stubGlobalFetch(fetchFn);
    await renderAndSettle(storeWith(fetchFn as unknown as typeof fetch));

    await openWorkspacePicker();
    const input = screen.getByTestId("cloud-workspace-folder-input") as HTMLInputElement;
    const clickSpy = vi.spyOn(input, "click");
    fireEvent.click(screen.getByRole("button", { name: "Choose folder…" }));
    expect(clickSpy).toHaveBeenCalledTimes(1);
  });

  it("leaves a name the user typed alone when a folder is picked afterwards", async () => {
    const fetchFn = mswFetch(
      ...cloudRoutes([
        http.get(`*/v1/workspaces/${NEW_WS}/docs`, () => docsPageResponse([], null)),
        http.get("*/v1/workspaces", () => workspacesResponse([NEW_SUMMARY])),
      ])
    );
    stubGlobalFetch(fetchFn);
    await renderAndSettle(storeWith(fetchFn as unknown as typeof fetch));

    await openFormAndTypeName("Field notes");
    await pickFolder([seedFile("notes/a.md", "# A")]);

    const nameField = screen.getByRole("textbox", { name: "Workspace name" }) as HTMLInputElement;
    expect(nameField.value).toBe("Field notes");
  });
});

// ---------------------------------------------------------------------------
// 4: create failure
// ---------------------------------------------------------------------------

describe("cloud host: create failures", () => {
  it("renders the envelope message verbatim and leaves the form open", async () => {
    const message = "A workspace with that name already exists in your account.";
    const fetchFn = mswFetch(
      ...cloudRoutes([
        http.get("*/v1/workspaces", () => workspacesResponse([])),
        http.post(
          "*/v1/workspaces",
          () =>
            new Response(
              JSON.stringify({
                code: "folder_not_empty",
                action: "fix_request",
                message,
                retryable: false,
              }),
              { status: 409, headers: { "Content-Type": "application/json" } }
            )
        ),
      ])
    );
    stubGlobalFetch(fetchFn);
    await renderAndSettle(storeWith(fetchFn as unknown as typeof fetch));

    await openFormAndTypeName("notes");
    await clickCreate();

    await waitFor(() => {
      expect(screen.getByText(message)).toBeTruthy();
    });
    expect(screen.queryByRole("dialog")).not.toBeNull();
    // Nothing was uploaded and nothing was selected.
    expect(uploadedPaths(fetchFn)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 5: partial upload failure
// ---------------------------------------------------------------------------

describe("cloud host: one file failing does not abort the rest", () => {
  it("uploads the other files, lists the failure verbatim, and stays open until Done", async () => {
    const message = "That document is too large to save.";
    const fetchFn = mswFetch(
      ...cloudRoutes([
        // This one file 413s; the others save.
        http.put(
          `*/v1/workspaces/${NEW_WS}/docs/b.md`,
          () =>
            new Response(
              JSON.stringify({
                code: "payload_too_large",
                action: "fix_request",
                message,
                retryable: false,
              }),
              { status: 413, headers: { "Content-Type": "application/json" } }
            )
        ),
        http.get(`*/v1/workspaces/${NEW_WS}/docs`, () => docsPageResponse([], null)),
        ...docPuts(["a.md", "c.md"], () => docSaveResponse("v1")),
        http.get("*/v1/workspaces", () => workspacesResponse([NEW_SUMMARY])),
        http.post("*/v1/workspaces", createdResponse),
      ])
    );
    stubGlobalFetch(fetchFn);
    await renderAndSettle(storeWith(fetchFn as unknown as typeof fetch));

    await openWorkspacePicker();
    await pickFolder([
      seedFile("notes/a.md", "# A"),
      seedFile("notes/b.md", "# B"),
      seedFile("notes/c.md", "# C"),
    ]);
    await clickCreate();

    // The failure list is up, verbatim, and the modal is still open.
    await waitFor(() => {
      expect(screen.getByText(`b.md: ${message}`)).toBeTruthy();
    });
    expect(screen.queryByRole("dialog")).not.toBeNull();
    // Every file was attempted — the 413 aborted nothing.
    expect(uploadedPaths(fetchFn)).toEqual(["a.md", "b.md", "c.md"]);

    // Done adopts the workspace that WAS created and closes.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Done" }));
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await waitFor(() => {
      expect(screen.getByTestId("header-workspace-trigger").textContent).toContain("notes");
    });
  });
});

// ---------------------------------------------------------------------------
// 6: local host — the section must not render
// ---------------------------------------------------------------------------

// The seed-upload cap (MAX_SEED_UPLOADS): a large folder pick seeds only the
// first N in-scope files, the picker summary says so, and out-of-scope files
// never count against the cap.
describe("planSeedUploads cap", () => {
  it("keeps only the first MAX_SEED_UPLOADS in-scope files and counts the rest", () => {
    const files = Array.from({ length: MAX_SEED_UPLOADS + 25 }, (_, i) =>
      seedFile(`notes/doc-${String(i).padStart(3, "0")}.md`, `# ${i}`)
    );
    const plan = planSeedUploads(files);
    expect(plan.uploads).toHaveLength(MAX_SEED_UPLOADS);
    expect(plan.skippedOverLimit).toBe(25);
    expect(plan.uploads[0]!.docPath).toBe("doc-000.md");
    expect(plan.uploads[MAX_SEED_UPLOADS - 1]!.docPath).toBe(
      `doc-${String(MAX_SEED_UPLOADS - 1).padStart(3, "0")}.md`
    );
  });

  it("unsupported files are filtered out and never consume cap slots", () => {
    const files: File[] = [];
    for (let i = 0; i < MAX_SEED_UPLOADS; i++) {
      files.push(seedFile(`notes/skip-${i}.png`, "binary"));
      files.push(seedFile(`notes/keep-${String(i).padStart(3, "0")}.md`, "# x"));
    }
    const plan = planSeedUploads(files);
    expect(plan.uploads).toHaveLength(MAX_SEED_UPLOADS);
    expect(plan.skippedOverLimit).toBe(0);
    expect(plan.uploads.every((u) => u.docPath.endsWith(".md"))).toBe(true);
  });

  it("under the cap, nothing is reported skipped", () => {
    const plan = planSeedUploads([seedFile("notes/a.md", "a"), seedFile("notes/b.html", "b")]);
    expect(plan.uploads.map((u) => u.docPath)).toEqual(["a.md", "b.html"]);
    expect(plan.skippedOverLimit).toBe(0);
  });

  it("the picker summary surfaces the cap after an oversized pick", async () => {
    const fetchFn = mswFetch(
      ...cloudRoutes([
        http.get(`*/v1/workspaces/${NEW_WS}/docs`, () => docsPageResponse([], null)),
        http.get("*/v1/workspaces", () => workspacesResponse([NEW_SUMMARY])),
      ])
    );
    stubGlobalFetch(fetchFn);
    await renderAndSettle(storeWith(fetchFn as unknown as typeof fetch));
    await openWorkspacePicker();
    await screen.findByRole("button", { name: "Choose folder…" });

    const files = Array.from({ length: MAX_SEED_UPLOADS + 7 }, (_, i) =>
      seedFile(`vault/doc-${i}.md`, "x")
    );
    await pickFolder(files);

    expect(
      screen.getByText(
        `${MAX_SEED_UPLOADS} documents from vault (first ${MAX_SEED_UPLOADS} of ${
          MAX_SEED_UPLOADS + 7
        } — upload limit is ${MAX_SEED_UPLOADS})`
      )
    ).toBeTruthy();
  });
});
