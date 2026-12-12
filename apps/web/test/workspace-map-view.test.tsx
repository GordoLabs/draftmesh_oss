// @vitest-environment jsdom
//
// The workspace landing page (issue #246, slices 5 + 7b): the map an
// assistant reads, rendered for a person, with summaries a person can rewrite.
//
//   - a JSON map renders title / summary / size / modified per document, one
//     row per folder with its count and description, the entry document's
//     summary as the lead, and the partial notice when the sweep ran out
//   - walking into a folder asks the daemon for THAT folder (`path=`) and
//     shows a breadcrumb back; clicking a document opens it
//   - an empty workspace is "No documents yet"; a failure is the shared
//     envelope message verbatim; a host without the route (501) steps aside to
//     the plain "Select a document" line
//   - editing a summary PUTs { contentHash, summary } and marks the row as
//     written by the person; a 412 re-reads the scope and says the document
//     changed
//   - the shell: selecting a workspace shows the map, the header's Map entry
//     returns to it from an open document

import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyError, type WorkspaceSummary } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import type { DaemonRequest } from "../src/connection/connection-store";
import { WorkspaceMapView, SELECT_A_DOCUMENT_COPY, SUMMARY_LIFETIME_HINT } from "../src/ui/workspace-map-view";
import {
  createWorkspaceMapStore,
  mapPath,
  parseMapResponse,
  summaryPath,
  type MapDirectory,
  type MapDoc,
} from "../src/workspaces/workspace-map-store";
import type { InboxItem, InboxLane, InboxReason, InboxSource } from "../src/inbox/inbox-partition";
import {
  TOKEN,
  docReadResponse,
  docsPageResponse,
  featureUnavailableResponse,
  identityResponse,
  infoResponse,
  marker,
  staleResponse,
  stubProvider,
  workspacesResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { openWorkspacePicker } from "./shell-test-utils";
import { getRememberedLandingLens, rememberLandingLens } from "../src/ui/landing-lens-memory";
import { rememberWorkspaceOpened } from "../src/workspaces/recent-workspaces";

// The switcher's "Recent" list is a localStorage fact, and this suite's jsdom
// has no usable Storage (see recent-workspaces.test.ts, which runs the module
// against a fake one for the same reason). What the SHELL owes is the CALL —
// that selecting a workspace records it — so that is what is spied on here.
vi.mock("../src/workspaces/recent-workspaces", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/workspaces/recent-workspaces")>();
  return { ...actual, rememberWorkspaceOpened: vi.fn() };
});

const WS = "01WSMAPAAAAAAAAAAAAAAAAAAA";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** A folder drill-in's map (`path=specs`). MSW ignores the query, so any other
 *  map request falls through to the next handler on the same path. */
function specsMapHandler(ws: string): RequestHandler {
  return http.get(`*/v1/workspaces/${ws}/map`, ({ request }) =>
    new URL(request.url).searchParams.get("path") === "specs" ? json(specsMap()) : undefined
  );
}

function mapDoc(over: Partial<MapDoc> & { path: string; title: string }): MapDoc {
  return {
    summary: "",
    summarySource: "none",
    headingCount: 0,
    ...over,
  };
}

const README = mapDoc({
  path: "README.md",
  title: "DraftMesh Docs",
  summary: "Everything about the product, in one folder: decisions, specs, plans and guides.",
  summarySource: "lead",
  byteSize: 4200,
  modifiedAt: "2026-09-01T12:00:00.000Z",
  contentHash: "sha256:readme-v1",
  headingCount: 4,
});

const OVERVIEW = mapDoc({
  path: "overview.md",
  title: "Product overview",
  summary: "Positioning and the locked decisions.",
  summarySource: "lead",
  byteSize: 1500,
  modifiedAt: "2026-08-20T12:00:00.000Z",
  contentHash: "sha256:overview-v1",
  headingCount: 2,
});

const SPECS_DIR: MapDirectory = {
  path: "specs",
  docCount: 3,
  directoryCount: 0,
  description: "Design documents, one per feature.",
  entryDoc: "specs/README.md",
  docs: [],
  directories: [],
  expanded: false,
};

function rootMap(over: { partial?: boolean; docs?: MapDoc[]; agentGuides?: string[]; knowledge?: unknown } = {}): unknown {
  return {
    scope: "",
    kind: "directory",
    depth: 1,
    format: "json",
    docCount: 5,
    ...(over.knowledge === undefined ? {} : { knowledge: over.knowledge }),
    ...(over.partial === true ? { partial: true } : {}),
    directory: {
      path: "",
      docCount: 5,
      directoryCount: 1,
      description: README.summary,
      entryDoc: "README.md",
      ...(over.agentGuides !== undefined ? { agentGuides: over.agentGuides } : {}),
      docs: over.docs ?? [README, OVERVIEW],
      directories: [SPECS_DIR],
      expanded: true,
    },
  };
}

function specsMap(): unknown {
  return {
    scope: "specs",
    kind: "directory",
    depth: 1,
    format: "json",
    docCount: 5,
    directory: {
      ...SPECS_DIR,
      expanded: true,
      docs: [
        mapDoc({
          path: "specs/map-design.md",
          title: "Workspace map design",
          summary: "How an agent orients in a workspace.",
          summarySource: "lead",
          byteSize: 9000,
          contentHash: "sha256:map-design-v1",
          headingCount: 6,
        }),
      ],
    },
  };
}

function emptyMap(): unknown {
  return {
    scope: "",
    kind: "directory",
    depth: 1,
    format: "json",
    docCount: 0,
    directory: { path: "", docCount: 0, directoryCount: 0, docs: [], directories: [], expanded: true },
  };
}

/** A DaemonRequest over a routed fetch mock, the way the connected shell hands one down. */
function requestOver(fetchFn: typeof fetch): DaemonRequest {
  return (path, init) =>
    fetchFn(`http://127.0.0.1:4545${path}`, {
      method: init?.method,
      body: init?.body,
      headers: init?.headers,
      signal: init?.signal,
    });
}

function renderView(fetchFn: typeof fetch, onOpenDoc = vi.fn()) {
  const store = createWorkspaceMapStore({ request: requestOver(fetchFn) });
  render(
    <WorkspaceMapView
      store={store}
      ws={WS}
      workspaceName="notes"
      onOpenDoc={onOpenDoc}
      currentPrincipal={{ principalId: "p-maya", displayName: "Maya", email: null, principalKind: "user" }}
    />
  );
  return { store, onOpenDoc };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("parseMapResponse", () => {
  it("accepts the wire shape and tolerates a summarySource it has never seen", () => {
    const raw = rootMap({ docs: [{ ...README, summarySource: "contributed" }] });
    const parsed = parseMapResponse(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.directory?.docs[0]?.summarySource).toBe("contributed");
    expect(parsed?.directory?.directories[0]?.docCount).toBe(3);
  });

  it("keeps valid knowledge enrichment and drops malformed optional claims", () => {
    const parsed = parseMapResponse(rootMap({
      knowledge: { evidence: "inferred" },
      docs: [
        { ...README, knowledge: { type: "metric", status: "stable", verification: { count: 1, humanClaim: true } } },
        { ...README, path: "notes.md", title: "Notes", knowledge: { type: "" } },
      ],
    }));
    expect(parsed?.knowledge).toEqual({ evidence: "inferred" });
    expect(parsed?.directory?.docs[0]?.knowledge).toEqual({
      type: "metric",
      status: "stable",
      verification: { count: 1, humanClaim: true },
    });
    expect(parsed?.directory?.docs[1]?.knowledge).toBeUndefined();
  });

  it("rejects a document entry with a wrongly-typed optional field", () => {
    const raw = rootMap({ docs: [{ ...README, byteSize: "big" as unknown as number }] });
    expect(parseMapResponse(raw)).toBeNull();
  });

  it("builds the two routes the page uses", () => {
    expect(mapPath(WS, "")).toBe(`/v1/workspaces/${WS}/map?format=json`);
    expect(mapPath(WS, "a/b")).toBe(`/v1/workspaces/${WS}/map?format=json&path=a%2Fb`);
    expect(summaryPath(WS, "specs/map design.md")).toBe(
      `/v1/workspaces/${WS}/docs/specs/map%20design.md/summary`
    );
  });
});

describe("WorkspaceMapView — rendering a map", () => {
  it("renders documents, folders, the lead and the partial notice from a JSON map", async () => {
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS}/map`, () => json(rootMap({ partial: true })))
    );
    renderView(fetchFn);

    expect(await screen.findByRole("heading", { level: 2, name: "notes" })).toBeTruthy();
    // The entry document's summary is the page lead.
    const lead = document.querySelector("[data-dm-map-lead]");
    expect(lead?.textContent).toContain(README.summary);
    expect(within(lead as HTMLElement).getByRole("button", { name: "From README.md" })).toBeTruthy();

    // Documents: title, summary, size, modified, sections.
    const docs = screen.getByRole("region", { name: "Documents" });
    expect(within(docs).getByRole("button", { name: "Product overview" })).toBeTruthy();
    expect(within(docs).getByText("Positioning and the locked decisions.")).toBeTruthy();
    expect(within(docs).getByText("1.5 KB · 2026-08-20 · 2 sections")).toBeTruthy();
    expect(within(docs).getByText("4.2 KB · 2026-09-01 · 4 sections")).toBeTruthy();

    // Folders: one row, count and description, no expansion client-side.
    const folders = screen.getByRole("region", { name: "Folders" });
    expect(within(folders).getByRole("button", { name: /specs\/ 3 documents/ })).toBeTruthy();
    expect(within(folders).getByText("Design documents, one per feature.")).toBeTruthy();

    // Partial: said out loud, with a refresh.
    const partial = document.querySelector("[data-dm-map-partial]");
    expect(partial?.textContent).toContain("Some documents haven't been read yet");
    expect(within(partial as HTMLElement).getByRole("button", { name: "Refresh" })).toBeTruthy();

    // Exactly one map GET, depth left to the daemon's default, JSON asked for.
    const mapCalls = fetchFn.mock.calls.filter(([input]) => String(input).includes("/map?"));
    expect(mapCalls).toHaveLength(1);
    expect(String(mapCalls[0]?.[0])).toContain("format=json");
    expect(String(mapCalls[0]?.[0])).not.toContain("depth=");
  });

  it("points at AGENTS.md / CLAUDE.md as guidance for assistants, opening them through the shell", async () => {
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS}/map`, () => json(rootMap({ agentGuides: ["AGENTS.md", "CLAUDE.md"] })))
    );
    const { onOpenDoc } = renderView(fetchFn);
    expect(await screen.findByRole("heading", { level: 2, name: "notes" })).toBeTruthy();
    const guides = document.querySelector("[data-dm-map-agent-guides]");
    expect(guides?.textContent).toContain("Guidance for assistants in this folder");
    fireEvent.click(within(guides as HTMLElement).getByRole("button", { name: "CLAUDE.md" }));
    expect(onOpenDoc).toHaveBeenCalledWith(WS, "CLAUDE.md");
    // The lead is still the README's summary — a guide never becomes the description.
    expect(document.querySelector("[data-dm-map-lead]")?.textContent).toContain(README.summary);
  });

  it("rejects a wrongly-typed agentGuides field", () => {
    const bad = rootMap() as { directory: Record<string, unknown> };
    bad.directory.agentGuides = "AGENTS.md";
    expect(parseMapResponse(bad)).toBeNull();
  });

  it("walks into a folder by asking for that folder's map, with a breadcrumb back", async () => {
    const fetchFn = mswFetch(
      specsMapHandler(WS),
      http.get(`*/v1/workspaces/${WS}/map`, () => json(rootMap()))
    );
    const { onOpenDoc } = renderView(fetchFn);

    const folders = await screen.findByRole("region", { name: "Folders" });
    fireEvent.click(within(folders).getByRole("button", { name: /specs\// }));

    expect(await screen.findByRole("heading", { level: 2, name: "specs" })).toBeTruthy();
    expect(screen.getByText("3 of 5 documents")).toBeTruthy();
    const specsCall = fetchFn.mock.calls.find(([input]) => String(input).includes("path=specs"));
    expect(specsCall).toBeTruthy();
    // The folder's lead is its own README's summary.
    expect(document.querySelector("[data-dm-map-lead]")?.textContent).toContain(
      "Design documents, one per feature."
    );

    // Opening a document goes through the shell's navigation.
    fireEvent.click(screen.getByRole("button", { name: "Workspace map design" }));
    expect(onOpenDoc).toHaveBeenCalledWith(WS, "specs/map-design.md");

    // Breadcrumb: the root crumb takes us back to the root map.
    const crumbs = screen.getByRole("navigation", { name: "Map location" });
    fireEvent.click(within(crumbs).getByRole("button", { name: "notes" }));
    expect(await screen.findByRole("heading", { level: 2, name: "notes" })).toBeTruthy();
  });

  it("an empty workspace is a success state: No documents yet", async () => {
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS}/map`, () => json(emptyMap()))
    );
    renderView(fetchFn);
    expect(await screen.findByText("No documents yet")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a failure renders the shared envelope message verbatim, with retry", async () => {
    const policy = classifyError("server_error");
    let calls = 0;
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS}/map`, () => {
        calls += 1;
        return calls === 1
          ? json(
              {
                code: "server_error",
                action: policy.action,
                message: "The map sweep fell over.",
                retryable: policy.retryable,
              },
              500
            )
          : json(rootMap());
      })
    );
    renderView(fetchFn);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The map sweep fell over.");
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { level: 2, name: "notes" })).toBeTruthy();
  });

  it("a host without the map route steps aside to the plain invitation, not an error", async () => {
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS}/map`, () => featureUnavailableResponse())
    );
    renderView(fetchFn);
    expect(await screen.findByText(SELECT_A_DOCUMENT_COPY)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("WorkspaceMapView — editing a summary", () => {
  it("PUTs { contentHash, summary } and marks the row as written by the person", async () => {
    const puts: { url: string; body: unknown }[] = [];
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes("/map?")) return json(rootMap());
      if (url.endsWith("/docs/overview.md/summary") && init?.method === "PUT") {
        const body: unknown = JSON.parse(String(init.body));
        puts.push({ url, body });
        return json({
          path: "overview.md",
          contentHash: "sha256:overview-v1",
          summary: "What DraftMesh is and the choices we will not revisit.",
          summarySource: "contributed",
        });
      }
      throw new TypeError(`no route for ${url}`);
    });
    renderView(fetchFn);

    fireEvent.click(await screen.findByRole("button", { name: "Edit summary of Product overview" }));
    const field = screen.getByRole("textbox", { name: "Summary of Product overview" });
    fireEvent.change(field, {
      target: { value: "What DraftMesh is and the choices we will not revisit." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save summary" }));

    await waitFor(() =>
      expect(screen.getByText("What DraftMesh is and the choices we will not revisit.")).toBeTruthy()
    );
    expect(puts).toHaveLength(1);
    expect(puts[0]?.body).toEqual({
      contentHash: "sha256:overview-v1",
      summary: "What DraftMesh is and the choices we will not revisit.",
    });
    // The editor is gone; the row says who wrote it.
    expect(screen.queryByRole("textbox", { name: "Summary of Product overview" })).toBeNull();
    const row = document.querySelector('[data-dm-map-doc="overview.md"]');
    expect(row?.querySelector("[data-dm-summary-source]")?.textContent).toBe("Written by Maya");
    // The other row is untouched.
    expect(screen.getAllByText(README.summary).length).toBeGreaterThan(0);
  });

  it("promises the same summary lifetime on every host: until the document changes, never 'until a restart'", async () => {
    // Both hosts keep a durable map now — a file per workspace locally, a
    // sealed Postgres row on the cloud host (issue #246, slice 6a) — so the
    // editor's hint carries no host qualifier at all. Before 6a the cloud
    // host's map was in memory and this hint said "until the service next
    // restarts" there; that copy must not come back, because it would now
    // deny a lifetime the host keeps.
    const fetchFn = vi.fn<typeof fetch>(async (input) => {
      if (String(input).includes("/map?")) return json(rootMap());
      throw new TypeError(`no route for ${String(input)}`);
    });
    renderView(fetchFn, vi.fn());
    fireEvent.click(await screen.findByRole("button", { name: "Edit summary of Product overview" }));
    const hint = screen.getByText(SUMMARY_LIFETIME_HINT).textContent ?? "";
    expect(hint).toContain("It stays until the document changes.");
    expect(hint).not.toContain("restart");
    expect(hint).not.toContain("memory");
  });

  it("on 412 re-reads the scope and says the document changed", async () => {
    let mapReads = 0;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes("/map?")) {
        mapReads += 1;
        // The second read is the daemon's CURRENT entry: new text, new hash.
        return json(
          mapReads === 1
            ? rootMap()
            : rootMap({
                docs: [
                  README,
                  { ...OVERVIEW, summary: "Positioning, rewritten this morning.", contentHash: "sha256:overview-v2" },
                ],
              })
        );
      }
      if (url.endsWith("/docs/overview.md/summary") && init?.method === "PUT") {
        return staleResponse("The document changed since it was read.");
      }
      throw new TypeError(`no route for ${url}`);
    });
    renderView(fetchFn);

    fireEvent.click(await screen.findByRole("button", { name: "Edit summary of Product overview" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Summary of Product overview" }), {
      target: { value: "My stale summary." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save summary" }));

    // The notice names the document and the reason; the row shows the refreshed entry.
    const changed = await waitFor(() => {
      const el = document.querySelector('[data-dm-map-notice="changed"]');
      if (el === null) throw new Error("no changed notice yet");
      return el;
    });
    expect(changed.getAttribute("role")).toBe("status");
    expect(changed.textContent).toContain("overview.md changed since the map was read");
    expect(screen.getByText("Positioning, rewritten this morning.")).toBeTruthy();
    expect(screen.queryByText("My stale summary.")).toBeNull();
    expect(mapReads).toBe(2);
    // No "written by" claim: nothing was written.
    const row = document.querySelector('[data-dm-map-doc="overview.md"]');
    expect(row?.querySelector("[data-dm-summary-source]")).toBeNull();

    // The editor closed — the draft was written against text that is gone.
    expect(screen.queryByRole("textbox", { name: "Summary of Product overview" })).toBeNull();
    // Trying again binds to the NEW hash.
    fireEvent.click(screen.getByRole("button", { name: "Edit summary of Product overview" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Summary of Product overview" }), {
      target: { value: "Second try." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save summary" }));
    await waitFor(() => {
      const put = fetchFn.mock.calls.filter(([, init]) => init?.method === "PUT");
      expect(put).toHaveLength(2);
      expect(JSON.parse(String(put[1]?.[1]?.body))).toEqual({
        contentHash: "sha256:overview-v2",
        summary: "Second try.",
      });
    });
  });

  it("a non-stale failure keeps the draft and shows the envelope message", async () => {
    const policy = classifyError("forbidden");
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes("/map?")) return json(rootMap());
      if (url.endsWith("/summary") && init?.method === "PUT") {
        return json(
          { code: "forbidden", action: policy.action, message: "Read-only access here.", retryable: policy.retryable },
          403
        );
      }
      throw new TypeError(`no route for ${url}`);
    });
    renderView(fetchFn);

    fireEvent.click(await screen.findByRole("button", { name: "Edit summary of Product overview" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Summary of Product overview" }), {
      target: { value: "Draft that must survive." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save summary" }));

    await waitFor(() =>
      expect(document.querySelector('[data-dm-map-notice="save-failed"]')?.textContent).toContain(
        "Read-only access here."
      )
    );
    const field = screen.getByRole("textbox", { name: "Summary of Product overview" }) as HTMLTextAreaElement;
    expect(field.value).toBe("Draft that must survive.");
  });

  it("offers no pencil for an entry with nothing to bind a summary to", async () => {
    const noHash = mapDoc({ path: "data/costs.json", title: "costs.json", byteSize: 300 });
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS}/map`, () => json(rootMap({ docs: [noHash, OVERVIEW] })))
    );
    renderView(fetchFn);
    expect(await screen.findByRole("button", { name: "Edit summary of Product overview" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit summary of costs.json" })).toBeNull();
    expect(screen.getByText("No summary yet")).toBeTruthy();
  });
});

describe("the shell: landing page and the header's Home entry", () => {
  const SUMMARY = wsSummary({ ws: WS, path: "/Users/maya/notes" });
  // Issue #447: a boot listing only ONE workspace opens it by itself. The
  // case that starts from "no workspace" lists this one too.
  const OTHER = wsSummary({ ws: "01WSMAPOTHEROTHEROTHEROTHE", path: "/Users/maya/other" });

  function storeWith(fetchFn: typeof fetch): ConnectionStore {
    return createConnectionStore({ discovery: stubProvider({ port: 4545, token: TOKEN }), fetchFn });
  }

  async function pickWorkspace(): Promise<void> {
    const listbox = await openWorkspacePicker();
    await waitFor(() => {
      const option = within(listbox)
        .getAllByRole("option")
        .find((o) => (o.textContent ?? "").includes("notes"));
      if (!option) throw new Error("no workspace option");
      const btn = option.querySelector("button");
      if (!btn) throw new Error("no option button");
      fireEvent.click(btn);
    });
  }

  it("selecting a workspace shows its map; a document opens from it; Home returns to it", async () => {
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS}/map`, () => json(rootMap())),
      http.get(`*/v1/workspaces/${WS}/docs/overview.md`, () => docReadResponse({ content: "# Product overview\n\nHello.", versionId: "V0" })),
      http.get(`*/v1/workspaces/${WS}/docs`, () => docsPageResponse([{ path: "overview.md", byteSize: 1500 }], null)),
      http.get(`*/v1/workspaces`, () => workspacesResponse([SUMMARY, OTHER])),
      http.get(`*/v1/info`, () => infoResponse())
    );
    const store = storeWith(fetchFn);
    render(<App store={store} />);
    await act(async () => {
      await store.connect();
    });

    // No workspace: no Home entry, no landing page.
    expect(screen.queryByTestId("header-map-trigger")).toBeNull();
    await pickWorkspace();

    // The landing page, and the Home entry marked current. #406 Phase 2: the
    // workspace name is the page's h1 now, not an h2 beside a document count.
    expect(await screen.findByRole("heading", { level: 1, name: "notes" })).toBeTruthy();
    const mapTrigger = screen.getByTestId("header-map-trigger");
    expect(mapTrigger.getAttribute("aria-current")).toBe("page");

    // Open a document from the landing page. #406 Phase 2: the root's full
    // Documents list is gone — "Recently edited" is what the root offers, and
    // it is fed by the workspace's own document listing.
    const row = await waitFor(() => {
      const found = document.querySelector('[data-dm-recent-doc="overview.md"]');
      if (found === null) throw new Error("no recent row");
      return found as HTMLElement;
    });
    fireEvent.click(row);
    // #1461 U5.5: a markdown document opens in Read — the ProseMirror view.
    expect(await screen.findByTestId("pm-host")).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1, name: "notes" })).toBeNull();
    expect(screen.getByTestId("header-map-trigger").getAttribute("aria-current")).toBeNull();

    // #406 Phase 3: the palette carries the same verb, under the same name —
    // "Go home", offered only while a document is open (there is nowhere to go
    // home FROM on the landing itself).
    await act(async () => {
      fireEvent.click(screen.getByTestId("header-search-trigger"));
    });
    const palette = await screen.findByRole("dialog");
    // The verb sections are withheld on an empty query — an unfiltered dump of
    // every verb is not an opening screen — so ask for it by name.
    await act(async () => {
      fireEvent.change(within(palette).getByRole("combobox"), { target: { value: "home" } });
    });
    expect(await within(palette).findByRole("option", { name: /Go home/ })).toBeTruthy();
    await act(async () => {
      fireEvent.keyDown(palette, { key: "Escape" });
    });

    // Home brings the landing page back.
    fireEvent.click(screen.getByTestId("header-map-trigger"));
    expect(await screen.findByRole("heading", { level: 1, name: "notes" })).toBeTruthy();
    expect(screen.queryByTestId("pm-host")).toBeNull();
    expect(screen.queryByTestId("cm-host")).toBeNull();

    // …and on the landing there is nowhere to go home FROM, so the row is not
    // offered even when it is asked for by name.
    await act(async () => {
      fireEvent.click(screen.getByTestId("header-search-trigger"));
    });
    const landingPalette = await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.change(within(landingPalette).getByRole("combobox"), { target: { value: "home" } });
    });
    expect(within(landingPalette).queryByRole("option", { name: /Go home/ })).toBeNull();
  });

  // #406 Phase 3: the header entry that used to say "Map" says HOME. "Map"
  // named a view, and the landing is now one page plus a secondary Workspace
  // map view (#773, entered from the landing's own header), so the shell header
  // names the destination.
  //
  // NOTE the testid is still `header-map-trigger` — a single element carries
  // one `data-testid`, and shell-address-sync / shell-tab-title select this
  // element by that id. The assertions below are on the accessible NAME, which
  // is the guard that actually describes the button.
  it("names the header entry Home, after the workspace it goes home to", async () => {
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS}/map`, () => json(rootMap())),
      http.get(`*/v1/workspaces/${WS}/docs`, () => docsPageResponse([], null)),
      http.get(`*/v1/workspaces`, () => workspacesResponse([SUMMARY])),
      http.get(`*/v1/info`, () => infoResponse())
    );
    const store = storeWith(fetchFn);
    render(<App store={store} />);
    await act(async () => {
      await store.connect();
    });
    await pickWorkspace();
    await screen.findByRole("heading", { level: 1, name: "notes" });

    const home = screen.getByTestId("header-map-trigger");
    expect(home.getAttribute("aria-label")).toBe("Home — notes");
    expect(home.getAttribute("title")).toBe("Home");
    // Icon-only: the workspace button beside it already names the workspace,
    // so the label is not printed twice in one row.
    expect(home.textContent).toBe("");
    // And nothing in the shell HEADER says "Map" any more — the only "Map"
    // left is the landing's own "Workspace map" button, which is a different
    // thing in a different place.
    const header = document.querySelector("header");
    expect(header).not.toBeNull();
    expect(within(header as HTMLElement).queryByRole("button", { name: "Map" })).toBeNull();
    const landingHeader = document.querySelector("[data-dm-workspace-landing-header]");
    expect(landingHeader).not.toBeNull();
    expect(
      within(landingHeader as HTMLElement).getByRole("button", { name: "Workspace map" })
    ).toBeTruthy();
  });

  it("a host without the map route keeps the old invitation", async () => {
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS}/docs`, () => docsPageResponse([], null)),
      http.get(`*/v1/workspaces`, () => workspacesResponse([SUMMARY])),
      http.get(`*/v1/info`, () => infoResponse())
    );
    const store = storeWith(fetchFn);
    render(<App store={store} />);
    await act(async () => {
      await store.connect();
    });
    await pickWorkspace();
    expect(await screen.findByText(SELECT_A_DOCUMENT_COPY)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Epic #406 Phase 2 — the landing the map view became.
//
//   - one sub line under an h1 title: the count, plus the sync age only when
//     the row carries one
//   - no relationship editor, link-request card or workspace deletion: the
//     OSS server has none of them
//   - "Waiting on you" is the FIRST section and is absent at zero; "Recently
//     edited" replaces the root's full document list
//   - a kind word only when a kind was chosen
//   - a folder DRILL-IN is untouched: its own heading, its own document list,
//     and none of the root's sections
// ---------------------------------------------------------------------------
describe("the landing (#406 Phase 2)", () => {
  const LANDING_NOW = Date.UTC(2026, 8, 22, 12, 0, 0);

  function landingItem(over: {
    docPath: string;
    reason: InboxReason;
    lane?: InboxLane;
    id?: string;
  }): InboxItem {
    return {
      id: over.id ?? over.docPath,
      lane: over.lane ?? "comment",
      docPath: over.docPath,
      marker: marker({ id: `m-${over.id ?? over.docPath}`, author: "Dana Whitfield" }),
      reason: over.reason,
      at: LANDING_NOW - 30 * 60_000,
    };
  }

  function renderLanding(
    over?: Partial<Parameters<typeof WorkspaceMapView>[0]> & { summaryOver?: Partial<WorkspaceSummary> }
  ) {
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS}/map`, () => json(rootMap())),
      http.get(`*/v1/workspaces/${LANDING_WS2}/map`, () => json(rootMap()))
    );
    const store = createWorkspaceMapStore({ request: requestOver(fetchFn) });
    const { summaryOver: _ignored, ...rest } = over ?? {};
    // `forWs` rebuilds the same landing for another workspace, so a test can
    // `rerender` a workspace switch.
    const forWs = (ws: string) => {
      const summary = { ...wsSummary({ ws, path: "/Users/maya/notes" }), ...over?.summaryOver };
      return (
        <WorkspaceMapView
          store={store}
          ws={ws}
          workspaceName="notes"
          onOpenDoc={vi.fn()}
          summary={summary}
          visibleWorkspaces={[summary]}
          onOpenWorkspace={vi.fn()}
          onSetKind={vi.fn()}
          now={LANDING_NOW}
          {...rest}
        />
      );
    };
    const { rerender } = render(forWs(WS));
    return { store, rerender, forWs };
  }
  const LANDING_WS2 = "01WSMAPBBBBBBBBBBBBBBBBBBB";

  it("starts the Show all list collapsed again on a workspace switch (#1190)", async () => {
    const sixty = Array.from({ length: 60 }, (_, i) => ({ path: `d${String(i).padStart(2, "0")}.md` }));
    const { rerender, forWs } = renderLanding({ summaryOver: { links: [] }, docsList: sixty });
    const rows = (region: HTMLElement) => region.querySelectorAll("[data-dm-recent-doc]");
    let recents = await screen.findByRole("region", { name: "A–Z" });
    expect(rows(recents)).toHaveLength(10);
    fireEvent.click(recents.querySelector<HTMLElement>("[data-dm-show-all-docs]")!);
    expect(rows(recents)).toHaveLength(60);

    rerender(forWs(LANDING_WS2));
    await waitFor(() => {
      recents = screen.getByRole("region", { name: "A–Z" });
      expect(rows(recents)).toHaveLength(10);
    });
    expect(recents.querySelector("[data-dm-show-all-docs]")?.getAttribute("aria-expanded")).toBe("false");
  });

  it("prints the count alone when the row has never reported a sync", async () => {
    renderLanding({ summaryOver: { links: [] } });
    expect(await screen.findByRole("heading", { level: 1, name: "notes" })).toBeTruthy();
    expect(screen.getByText("5 documents")).toBeTruthy();
  });

  it("adds the sync age when the row carries one", async () => {
    renderLanding({
      summaryOver: { links: [], lastSyncedAt: new Date(LANDING_NOW - 2 * 60_000).toISOString() },
    });
    expect(await screen.findByText("5 documents · synced 2 minutes ago")).toBeTruthy();
  });

  it("draws no relationship chips, Organize button, link-request card or deletion controls", async () => {
    const PEER = "01WSPEERAAAAAAAAAAAAAAAAAA";
    const peer = wsSummary({ ws: PEER, path: "/Users/maya/pricing" });
    // A row as a hosted account once sent it: links, a pending request, and a
    // scheduled deletion. None of it may surface.
    const summary = {
      ...wsSummary({ ws: WS, path: "/Users/maya/notes" }),
      links: [{ ws: PEER, relation: "related" as const, direction: "peer" as const }],
      deletionScheduledFor: "2026-12-02T09:00:00.000Z",
    } as WorkspaceSummary;
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS}/map`, () => json(rootMap()))
    );
    const store = createWorkspaceMapStore({ request: requestOver(fetchFn) });
    render(
      <WorkspaceMapView
        store={store}
        ws={WS}
        workspaceName="notes"
        onOpenDoc={vi.fn()}
        summary={summary}
        visibleWorkspaces={[summary, peer]}
        onOpenWorkspace={vi.fn()}
        onNewDocument={vi.fn()}
        now={LANDING_NOW}
      />
    );
    expect(await screen.findByRole("heading", { level: 1, name: "notes" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "New document" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Related/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Organize/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^\+ / })).toBeNull();
    expect(screen.queryByRole("button", { name: /Delete workspace/ })).toBeNull();
    expect(screen.queryByText(/scheduled|deletion/i)).toBeNull();
    expect(document.querySelector("[data-dm-link-requests], [data-dm-link-chip]")).toBeNull();
  });

  it("offers New document only when the shell passes the opener", async () => {
    const onNewDocument = vi.fn();
    renderLanding({ summaryOver: { links: [] }, onNewDocument });
    fireEvent.click(await screen.findByRole("button", { name: "New document" }));
    expect(onNewDocument).toHaveBeenCalled();
    cleanup();
    renderLanding({ summaryOver: { links: [] } });
    await screen.findByRole("heading", { level: 1, name: "notes" });
    expect(screen.queryByRole("button", { name: "New document" })).toBeNull();
  });

  it("names no kind while none is chosen, and names it once one is", async () => {
    renderLanding({ summaryOver: { links: [], kind: null } });
    await screen.findByRole("heading", { level: 1, name: "notes" });
    expect(screen.queryByText("Not chosen")).toBeNull();
    expect(screen.getByRole("button", { name: /Choose a kind…/ })).toBeTruthy();
    cleanup();
    renderLanding({ summaryOver: { links: [], kind: "project" } });
    await screen.findByRole("heading", { level: 1, name: "notes" });
    expect(screen.getByRole("button", { name: /Project/ })).toBeTruthy();
  });

  it("puts Waiting on you first, above Recently edited, and hides it at zero", async () => {
    const onOpenWaitingItem = vi.fn();
    renderLanding({
      summaryOver: { links: [] },
      inboxItems: [
        landingItem({ docPath: "overview.md", reason: "signoff-requested", lane: "approval" }),
      ],
      docsList: [
        { path: "overview.md", modifiedAt: new Date(LANDING_NOW - 3600_000).toISOString() },
        { path: "README.md", modifiedAt: new Date(LANDING_NOW - 7200_000).toISOString() },
      ],
      onOpenWaitingItem,
    });
    const waiting = await screen.findByRole("region", { name: "Waiting on you" });
    const recents = screen.getByRole("region", { name: "Recently edited" });
    // DOM order: the section addressed to this person comes first.
    expect(waiting.compareDocumentPosition(recents) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // #766: on the dated basis too, the waiting document is listed once — in
    // Waiting, not again in Recently edited.
    expect(recents.querySelector('[data-dm-recent-doc="overview.md"]')).toBeNull();
    expect(recents.querySelector('[data-dm-recent-doc="README.md"]')).not.toBeNull();
    fireEvent.click(within(waiting).getByRole("button", { name: "Review…" }));
    expect(onOpenWaitingItem).toHaveBeenCalledTimes(1);

    cleanup();
    renderLanding({
      summaryOver: { links: [] },
      // `replied` is activity, not a task — the section stays away.
      inboxItems: [landingItem({ docPath: "overview.md", reason: "replied" })],
      docsList: [{ path: "overview.md" }],
    });
    await screen.findByRole("heading", { level: 1, name: "notes" });
    expect(screen.queryByRole("region", { name: "Waiting on you" })).toBeNull();
  });

  it("lists a waiting document ONCE: the A–Z list below Waiting leaves it out (#766)", async () => {
    // Undated listing → the A–Z basis, where the duplicate used to be.
    renderLanding({
      summaryOver: { links: [] },
      inboxItems: [
        landingItem({ docPath: "overview.md", reason: "signoff-requested", lane: "approval" }),
        // `replied` is not a Waiting row, so its document stays in the list.
        landingItem({ docPath: "notes/replied.md", reason: "replied", id: "r1" }),
      ],
      docsList: [{ path: "overview.md" }, { path: "README.md" }, { path: "notes/replied.md" }],
    });
    const waiting = await screen.findByRole("region", { name: "Waiting on you" });
    expect(waiting.querySelectorAll('[data-dm-waiting-row="overview.md"]')).toHaveLength(1);
    const list = screen.getByRole("region", { name: "Other documents, A–Z" });
    expect(waiting.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(list.querySelector('[data-dm-recent-doc="overview.md"]')).toBeNull();
    // Plain A–Z — no waiting-first bump for the `replied` document.
    expect(
      [...list.querySelectorAll("[data-dm-recent-doc]")].map((r) => r.getAttribute("data-dm-recent-doc"))
    ).toEqual(["README.md", "notes/replied.md"]);
    // The waiting document appears exactly once on the whole page.
    expect(document.querySelectorAll('[data-dm-recent-doc="overview.md"]')).toHaveLength(0);
    expect(screen.queryByRole("region", { name: "Waiting on you, then A–Z" })).toBeNull();
  });

  it("omits the A–Z list when every document is already in Waiting (#766)", async () => {
    renderLanding({
      summaryOver: { links: [] },
      inboxItems: [
        landingItem({ docPath: "overview.md", reason: "signoff-requested", lane: "approval" }),
      ],
      docsList: [{ path: "overview.md" }],
    });
    expect(await screen.findByRole("region", { name: "Waiting on you" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: /A–Z|Recently edited/ })).toBeNull();
    expect(document.querySelectorAll("[data-dm-recent-doc]")).toHaveLength(0);
  });

  it("prints the DOCUMENT's open count, not the count of what names me", async () => {
    // The bug: "N open" was folded out of the PARTITIONED inbox, so a document
    // carrying eight open threads none of which name this viewer printed
    // nothing at all — and one that named them once printed "1 open" over the
    // document header's own "8". The raw sweep is the only honest input.
    const sources: InboxSource[] = Array.from({ length: 8 }, (_unused, i) => ({
      docPath: "overview.md",
      marker: marker({ id: `m-${i}`, author: "Dana Whitfield" }),
    }));
    renderLanding({
      summaryOver: { links: [] },
      inboxItems: [],
      inboxSources: sources,
      docsList: [
        { path: "overview.md", modifiedAt: new Date(LANDING_NOW - 3600_000).toISOString() },
      ],
    });
    const recents = await screen.findByRole("region", { name: "Recently edited" });
    expect(within(recents).getByText(/8 open/)).toBeTruthy();
    // …and the section that IS about this viewer stays away: none of the eight
    // addresses them.
    expect(screen.queryByRole("region", { name: "Waiting on you" })).toBeNull();
  });

  it("replaces the root's full Documents list with Recently edited", async () => {
    renderLanding({
      summaryOver: { links: [] },
      docsList: [{ path: "overview.md", modifiedAt: new Date(LANDING_NOW - 3600_000).toISOString() }],
    });
    expect(await screen.findByRole("region", { name: "Recently edited" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Documents" })).toBeNull();
    // The folder list is untouched — it IS the way to the full list.
    expect(screen.getByRole("region", { name: "Folders" })).toBeTruthy();
  });

  it("an EMPTY listing still means Phase 2 — not a flash of the old document dump", async () => {
    // The listing is empty for a whole render after a workspace is selected
    // (its GET is in flight) and stays empty when that GET fails. PRESENCE of
    // the prop is the switch, so neither case paints the root's full list.
    renderLanding({ summaryOver: { links: [] }, docsList: [] });
    await screen.findByRole("heading", { level: 1, name: "notes" });
    expect(screen.queryByRole("region", { name: "Documents" })).toBeNull();
    expect(screen.queryByRole("region", { name: /Recently edited|A–Z/ })).toBeNull();
  });

  it("keeps the root's document list on a caller that hands over no listing", async () => {
    renderLanding({ summaryOver: { links: [] } });
    expect(await screen.findByRole("region", { name: "Documents" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Recently edited" })).toBeNull();
  });

  it("leaves a folder drill-in exactly as it was", async () => {
    const fetchFn = mswFetch(
      specsMapHandler(WS),
      http.get(`*/v1/workspaces/${WS}/map`, () => json(rootMap()))
    );
    const store = createWorkspaceMapStore({ request: requestOver(fetchFn) });
    const summary = { ...wsSummary({ ws: WS, path: "/Users/maya/notes" }), links: [] };
    render(
      <WorkspaceMapView
        store={store}
        ws={WS}
        workspaceName="notes"
        onOpenDoc={vi.fn()}
        summary={summary}
        visibleWorkspaces={[summary]}
        onOpenWorkspace={vi.fn()}
        now={LANDING_NOW}
        inboxItems={[landingItem({ docPath: "specs/map-design.md", reason: "assigned" })]}
        docsList={[{ path: "overview.md", modifiedAt: new Date(LANDING_NOW).toISOString() }]}
      />
    );
    fireEvent.click(await screen.findByRole("button", { name: /^specs\// }));
    expect(await screen.findByRole("heading", { level: 2, name: "specs" })).toBeTruthy();
    // The drill-in is the full list, and none of the root's sections follow it in.
    expect(screen.getByRole("region", { name: "Documents" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Waiting on you" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Recently edited" })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Epic #406 Phase 2 — the shell side: ONE sweep per workspace selection feeds
// the landing's sections AND the badge on the workspace button, and the same
// selection is what the switcher's "Recent" list is built from.
// ---------------------------------------------------------------------------
describe("the shell: one sweep, the badge, and the recents (#406 Phase 2)", () => {
  const SUMMARY = wsSummary({ ws: WS, path: "/Users/maya/notes" });

  function sweepResponse(items: { docPath: string; marker: unknown }[]): Response {
    return json({ items });
  }

  async function bootAndPick(fetchFn: typeof fetch): Promise<void> {
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
    });
    render(<App store={store} />);
    await act(async () => {
      await store.connect();
    });
    const listbox = await openWorkspacePicker();
    await waitFor(() => {
      const option = within(listbox)
        .getAllByRole("option")
        .find((o) => (o.textContent ?? "").includes("notes"));
      if (!option) throw new Error("no workspace option");
      const btn = option.querySelector("button");
      if (!btn) throw new Error("no option button");
      fireEvent.click(btn);
    });
  }

  function routes(items: { docPath: string; marker: unknown }[]): {
    fetchFn: typeof fetch;
    sweeps: () => number;
  } {
    let sweeps = 0;
    const fetchFn = mswFetch(
      // Only the open sweep: `?status=resolved&type=question` falls through to
      // DEFAULT_HANDLERS' 501, as the old prefix guard answered it.
      http.get(`*/v1/workspaces/${WS}/markers`, ({ request }) => {
        if (new URL(request.url).searchParams.get("status") !== "open") return undefined;
        sweeps += 1;
        return sweepResponse(items);
      }),
      http.get(`*/v1/workspaces/${WS}/map`, () => json(rootMap())),
      // The notification row opens overview.md; the old `/docs` prefix answered
      // that read with this same listing body, so it is declared to keep it.
      http.get(`*/v1/workspaces/${WS}/docs/overview.md`, () => docsPageResponse([], null)),
      http.get(`*/v1/workspaces/${WS}/docs`, () => docsPageResponse([], null)),
      http.get("*/v1/identity", () => identityResponse({ principalId: "p-maya", displayName: "Maya" })),
      http.get("*/v1/workspaces", () => workspacesResponse([SUMMARY])),
      http.get("*/v1/info", () => infoResponse())
    );
    return { fetchFn, sweeps: () => sweeps };
  }

  it("sweeps the workspace on selection, badges the button, and remembers the workspace", async () => {
    // This one crosses the wire, so it must satisfy `parseAnnotation` — which
    // REQUIRES `spliceByteOffset`. The `marker()` fixture carries it; a
    // hand-rolled envelope without it parses to null and the sweep sees an
    // empty workspace.
    const assigned = marker({
      id: "m-assigned",
      author: "Dana Whitfield",
      timestamp: new Date(Date.now() - 60_000).toISOString(),
      anchor: "a passage",
      assignedTo: { name: "Maya", principalId: "p-maya" },
    });
    const { fetchFn, sweeps } = routes([{ docPath: "overview.md", marker: assigned }]);
    await bootAndPick(fetchFn);

    // The sweep runs because a workspace was SELECTED — no palette involved.
    await waitFor(() => expect(sweeps()).toBeGreaterThan(0));

    // Issue #939 D2: the count is on the notifications bell, not the
    // workspace button.
    const badge = await screen.findByTestId("header-notifications-badge");
    expect(badge.textContent).toBe("1");
    // The count reaches assistive tech through the label; the pill is hidden.
    expect(badge.getAttribute("aria-hidden")).toBe("true");
    expect(
      screen.getByTestId("header-notifications-trigger").getAttribute("aria-label")
    ).toBe("Notifications, 1 waiting");
    expect(screen.queryByTestId("header-workspace-waiting")).toBeNull();
    expect(screen.getByTestId("header-workspace-trigger").getAttribute("aria-label")).toBeNull();

    // The same selection seeds the switcher's Recent list.
    expect(vi.mocked(rememberWorkspaceOpened).mock.calls.map((c) => c[0])).toContain(WS);
  });

  it("carries no badge and no extra accessible name when nothing is waiting", async () => {
    const { fetchFn, sweeps } = routes([]);
    await bootAndPick(fetchFn);
    await waitFor(() => expect(sweeps()).toBeGreaterThan(0));
    await screen.findByRole("heading", { level: 1, name: "notes" });
    expect(screen.queryByTestId("header-workspace-waiting")).toBeNull();
    // Byte-identical to Phase 1: no aria-label at all, so the name is the text.
    expect(screen.getByTestId("header-workspace-trigger").getAttribute("aria-label")).toBeNull();
    // Issue #939: the bell is present at zero; only its badge is absent.
    expect(screen.getByTestId("header-notifications-trigger").getAttribute("aria-label")).toBe(
      "Notifications"
    );
    expect(screen.queryByTestId("header-notifications-badge")).toBeNull();
  });

  it("opens the notifications menu, re-sweeps, and a row lands in the document (#939)", async () => {
    const assigned = marker({
      id: "m-assigned",
      author: "Dana Whitfield",
      timestamp: new Date(Date.now() - 60_000).toISOString(),
      anchor: "a passage",
      assignedTo: { name: "Maya", principalId: "p-maya" },
    });
    const { fetchFn, sweeps } = routes([{ docPath: "overview.md", marker: assigned }]);
    await bootAndPick(fetchFn);
    await screen.findByTestId("header-notifications-badge");
    const before = sweeps();

    const bell = screen.getByTestId("header-notifications-trigger");
    fireEvent.click(bell);
    const menu = await screen.findByRole("dialog", { name: "Notifications" });
    expect(bell.getAttribute("aria-expanded")).toBe("true");
    // D4: opening the menu refreshes the sweep it lists.
    await waitFor(() => expect(sweeps()).toBeGreaterThan(before));

    const row = await waitFor(() => {
      const found = menu.querySelector('[data-dm-notification-row="overview.md"]');
      if (found === null) throw new Error("no notification row");
      return found as HTMLElement;
    });
    expect(row.textContent ?? "").toMatch(/Dana Whitfield/);
    expect(screen.getByTestId("header-map-trigger").getAttribute("aria-current")).toBe("page");

    fireEvent.click(row);
    // The popover closes and the shell has left the landing for the document.
    expect(screen.queryByRole("dialog", { name: "Notifications" })).toBeNull();
    await waitFor(() =>
      expect(screen.getByTestId("header-map-trigger").getAttribute("aria-current")).toBeNull()
    );
  });
});

// ---------------------------------------------------------------------------
// Issue #773 — the Workspace map view.
//
// Phase 2 replaced the root's 353-row document dump with Waiting on you ·
// Recently edited · Folders. #406 Phase 3 put the dump back behind a
// "Folders | Map" segmented control; #773 replaced that control with ONE
// landing plus a secondary view: a "Workspace map" button opens the root's
// inventory as an assistant reads it (folders with description and count,
// every top-level document with its summary line, the agent guides), "Close
// map" returns, and the choice is remembered per workspace for the session.
// "Waiting on you" and "Waiting on others" stay first in BOTH views.
//
// Every case uses its OWN workspace id: the memory is a module-level Map and a
// shared id would leak one case's choice into the next.
// ---------------------------------------------------------------------------
describe("the Workspace map view (#773)", () => {
  const LENS_NOW = Date.UTC(2026, 8, 22, 12, 0, 0);
  const MAYA = { principalId: "p-maya", displayName: "Maya", email: null, principalKind: "user" as const };

  function renderLens(
    ws: string,
    over?: Partial<Parameters<typeof WorkspaceMapView>[0]> & {
      summaryOver?: Partial<WorkspaceSummary>;
      mapOver?: { partial?: boolean; agentGuides?: string[] };
      /** Extra routes, declared AHEAD of the root map (a drill-in's `path=`). */
      routes?: RequestHandler[];
      /** Answers the root map GET; defaults to `rootMap(mapOver)` every time. */
      rootGet?: () => Response;
      strict?: boolean;
    }
  ) {
    const fetchFn = mswFetch(
      ...(over?.routes ?? []),
      http.get(`*/v1/workspaces/${ws}/map`, over?.rootGet ?? (() => json(rootMap(over?.mapOver))))
    );
    const store = createWorkspaceMapStore({ request: requestOver(fetchFn) });
    const summary = {
      ...wsSummary({ ws, path: "/Users/maya/notes" }),
      links: [],
      ...over?.summaryOver,
    };
    const { summaryOver: _s, mapOver: _m, routes: _r, rootGet: _g, strict, ...rest } = over ?? {};
    const view = (
      <WorkspaceMapView
        store={store}
        ws={ws}
        workspaceName="notes"
        onOpenDoc={vi.fn()}
        summary={summary}
        visibleWorkspaces={[summary]}
        onOpenWorkspace={vi.fn()}
        now={LENS_NOW}
        docsList={[{ path: "overview.md", modifiedAt: new Date(LENS_NOW - 3600_000).toISOString() }]}
        {...rest}
      />
    );
    render(strict === true ? <StrictMode>{view}</StrictMode> : view);
    return { store, fetchFn };
  }

  function entryButton(): HTMLElement | null {
    return screen.queryByRole("button", { name: "Workspace map" });
  }

  function landingHeader(): HTMLElement {
    const header = document.querySelector("[data-dm-workspace-landing-header]");
    expect(header).not.toBeNull();
    return header as HTMLElement;
  }

  it("reconciles a cold list once the caller-scoped root map warms Knowledge metadata", async () => {
    const ws = "01WSMAPV0000000000000COLD";
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${ws}/map`, () => json(rootMap({ knowledge: { evidence: "inferred" } })))
    );
    const store = createWorkspaceMapStore({ request: requestOver(fetchFn) });
    const summary = { ...wsSummary({ ws, path: "/Users/maya/knowledge" }), links: [] };
    const warmed = vi.fn();
    const common = {
      store,
      ws,
      workspaceName: "knowledge",
      onOpenDoc: vi.fn(),
      summary,
      visibleWorkspaces: [summary],
      onRootMapWarm: warmed,
      now: LENS_NOW,
    };
    const view = render(
      <StrictMode>
        <WorkspaceMapView {...common} docsList={[{ path: "overview.md", title: "Overview" }]} />
      </StrictMode>
    );

    expect(await screen.findByRole("region", { name: "Knowledge" })).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Other documents" })).getByText("Overview")).toBeTruthy();
    expect(warmed).toHaveBeenCalledTimes(1);

    view.rerender(
      <StrictMode>
        <WorkspaceMapView
          {...common}
          docsList={[{ path: "overview.md", title: "Overview", knowledge: { type: "metric", status: "stable" } }]}
        />
      </StrictMode>
    );
    expect(await screen.findByRole("region", { name: "metric" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Other documents" })).toBeNull();
    expect(warmed).toHaveBeenCalledTimes(1);
  });

  async function openMap(): Promise<void> {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Workspace map" }));
    });
  }

  it("the landing offers a plain Workspace map button, even with no New document opener", async () => {
    renderLens("01WSMAPV0000000000000000A", { mapOver: { agentGuides: ["AGENTS.md"] } });
    await screen.findByRole("heading", { level: 1, name: "notes" });
    // The old segmented control is gone.
    expect(screen.queryByRole("group", { name: "Landing view" })).toBeNull();
    // `renderLens` passes no `onNewDocument`: the entry never depends on it.
    expect(screen.queryByRole("button", { name: "New document" })).toBeNull();
    const button = within(landingHeader()).getByRole("button", { name: "Workspace map" });
    expect(button.hasAttribute("data-dm-workspace-map-open")).toBe(true);
    // It switches the page's view; it toggles no state.
    expect(button.hasAttribute("aria-pressed")).toBe(false);
    expect(button.hasAttribute("aria-expanded")).toBe(false);
    // The landing: recents and Folders, NOT the inventory and NOT the guides.
    expect(document.querySelector("[data-dm-recent-docs]")).not.toBeNull();
    expect(screen.getByRole("region", { name: "Folders" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Documents" })).toBeNull();
    expect(document.querySelector("[data-dm-map-agent-guides]")).toBeNull();
    expect(document.querySelector("[data-dm-workspace-map-view]")).toBeNull();
  });

  it("opening the view focuses its h2 and shows the inventory, with Waiting still first", async () => {
    const ask = marker({
      id: "ask-maya",
      type: "approval_request",
      author: "Maya",
      principalId: "p-maya",
      assignedTo: { name: "Dana Whitfield", principalId: "p-dana" },
      payload: { contentHash: "sha256:x", dueDate: "2026-01-15" },
      spliceByteOffset: 0,
      timestamp: new Date(LENS_NOW - 60_000).toISOString(),
    });
    renderLens("01WSMAPV0000000000000000B", {
      mapOver: { agentGuides: ["AGENTS.md"] },
      currentPrincipal: MAYA,
      inboxItems: [
        {
          id: "w1",
          lane: "approval",
          docPath: "overview.md",
          marker: marker({ id: "m-w1", author: "Dana Whitfield" }),
          reason: "signoff-requested",
          at: LENS_NOW - 30 * 60_000,
        },
      ],
      inboxSources: [{ docPath: "README.md", marker: ask }],
    });
    await screen.findByRole("heading", { level: 1, name: "notes" });
    expect(screen.getByRole("region", { name: "Waiting on you" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Waiting on others" })).toBeTruthy();

    await openMap();

    expect(document.querySelector("[data-dm-workspace-map-view]")).not.toBeNull();
    const view = screen.getByRole("region", { name: "Workspace map" });
    const h2 = within(view).getByRole("heading", { level: 2, name: "Workspace map" });
    expect(document.activeElement).toBe(h2);
    expect(view.textContent).toContain(
      "What an assistant sees at the top level of this workspace: each document's title, summary and size, and each folder's description."
    );
    expect(within(view).getByRole("button", { name: "Close map" }).hasAttribute("data-dm-workspace-map-close")).toBe(true);
    // Inside the view, the header carries no entry.
    expect(within(landingHeader()).queryByRole("button", { name: "Workspace map" })).toBeNull();
    expect(entryButton()).toBeNull();

    // The inventory: every root document, with summary, sections and the pencil.
    const documents = within(view).getByRole("region", { name: "Documents" });
    expect(within(documents).getByRole("button", { name: "DraftMesh Docs" })).toBeTruthy();
    expect(within(documents).getByRole("button", { name: "Product overview" })).toBeTruthy();
    expect(within(documents).getByText("Positioning and the locked decisions.")).toBeTruthy();
    expect(within(documents).getByText(/2 sections/)).toBeTruthy();
    expect(within(documents).getByRole("button", { name: "Edit summary of Product overview" })).toBeTruthy();
    // Invariant 4: the waiting document is NOT filtered out of the inventory.
    expect(within(documents).getByRole("button", { name: "Product overview" })).toBeTruthy();
    // Folders keeps its description and count.
    const folders = within(view).getByRole("region", { name: "Folders" });
    expect(within(folders).getByText("Design documents, one per feature.")).toBeTruthy();
    expect(within(folders).getByRole("button", { name: /specs\/ 3 documents/ })).toBeTruthy();
    // The guides moved into the view's section.
    const guides = view.querySelector("[data-dm-map-agent-guides]");
    expect(guides?.textContent).toContain("AGENTS.md");
    expect(document.querySelectorAll("[data-dm-map-agent-guides]")).toHaveLength(1);

    // Invariant 3: both Waiting sections are still on the page, above the view.
    const waiting = screen.getByRole("region", { name: "Waiting on you" });
    expect(waiting.querySelector('[data-dm-waiting-row="overview.md"]')).not.toBeNull();
    expect(screen.getByRole("region", { name: "Waiting on others" })).toBeTruthy();
    expect(waiting.compareDocumentPosition(view) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // …and the recents step aside: the inventory replaces them.
    expect(document.querySelector("[data-dm-recent-docs]")).toBeNull();
  });

  it("Close map returns to the landing and focuses the Workspace map button", async () => {
    renderLens("01WSMAPV0000000000000000C");
    await screen.findByRole("heading", { level: 1, name: "notes" });
    await openMap();
    expect(screen.getByRole("region", { name: "Documents" })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Close map" }));
    });
    expect(screen.queryByRole("region", { name: "Documents" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Workspace map" })).toBeNull();
    expect(document.querySelector("[data-dm-recent-docs]")).not.toBeNull();
    expect(document.activeElement).toBe(entryButton());
  });

  it("remembers the view per workspace, and a remembered restore moves no focus", async () => {
    const A = "01WSMAPV0000000000000000D";
    const B = "01WSMAPV0000000000000000E";
    renderLens(A);
    await screen.findByRole("heading", { level: 1, name: "notes" });
    await openMap();
    expect(screen.getByRole("region", { name: "Documents" })).toBeTruthy();
    cleanup();

    // A different workspace is untouched by A's choice.
    renderLens(B);
    await screen.findByRole("heading", { level: 1, name: "notes" });
    expect(entryButton()).not.toBeNull();
    expect(screen.queryByRole("region", { name: "Documents" })).toBeNull();
    cleanup();

    // …and coming back to A returns to the view it was left in — under
    // StrictMode's double effects, with focus left exactly where it was. The
    // store is ALREADY loaded when the view mounts (as the shell's is when
    // Home brings the landing back), so the heading exists on the very first
    // commit: an effect that focused on any "map" render would fire here.
    (document.activeElement as HTMLElement | null)?.blur();
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${A}/map`, () => json(rootMap()))
    );
    const store = createWorkspaceMapStore({ request: requestOver(fetchFn) });
    await act(async () => {
      await store.open(A, "");
    });
    const summary = { ...wsSummary({ ws: A, path: "/Users/maya/notes" }), links: [] };
    render(
      <StrictMode>
        <WorkspaceMapView
          store={store}
          ws={A}
          workspaceName="notes"
          onOpenDoc={vi.fn()}
          summary={summary}
          visibleWorkspaces={[summary]}
          now={LENS_NOW}
          docsList={[{ path: "overview.md" }]}
        />
      </StrictMode>
    );
    const h2 = screen.getByRole("heading", { level: 2, name: "Workspace map" });
    expect(screen.getByRole("region", { name: "Documents" })).toBeTruthy();
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.activeElement).not.toBe(h2);
    expect(document.activeElement).toBe(document.body);
  });

  it("offers no entry with no listing, inside a folder, or on an empty workspace", async () => {
    // A caller that hands over no `docsList` already shows the map rendering,
    // agent guides included.
    const NOLIST = "01WSMAPV0000000000000000F";
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${NOLIST}/map`, () => json(rootMap({ agentGuides: ["AGENTS.md"] })))
    );
    const store = createWorkspaceMapStore({ request: requestOver(fetchFn) });
    const summary = { ...wsSummary({ ws: NOLIST, path: "/Users/maya/notes" }), links: [] };
    render(
      <WorkspaceMapView
        store={store}
        ws={NOLIST}
        workspaceName="notes"
        onOpenDoc={vi.fn()}
        summary={summary}
        visibleWorkspaces={[summary]}
        now={LENS_NOW}
      />
    );
    await screen.findByRole("heading", { level: 1, name: "notes" });
    expect(entryButton()).toBeNull();
    expect(screen.getByRole("region", { name: "Documents" })).toBeTruthy();
    expect(document.querySelector("[data-dm-map-agent-guides]")).not.toBeNull();
    cleanup();

    // A folder drill-in is the list the reader asked for by walking in.
    const DRILL = "01WSMAPV0000000000000000G";
    renderLens(DRILL, {
      routes: [specsMapHandler(DRILL)],
    });
    await screen.findByRole("heading", { level: 1, name: "notes" });
    expect(entryButton()).not.toBeNull();
    await act(async () => {
      fireEvent.click(within(screen.getByRole("region", { name: "Folders" })).getByRole("button", { name: /specs\// }));
    });
    await screen.findByRole("heading", { level: 2, name: "specs" });
    expect(entryButton()).toBeNull();
    cleanup();

    // An empty workspace — even one remembered in "map" — is the landing's
    // "No documents yet", with no entry, and the memory is left alone.
    const EMPTY = "01WSMAPV0000000000000000H";
    rememberLandingLens(EMPTY, "map");
    renderLens(EMPTY, { rootGet: () => json(emptyMap()) });
    expect(await screen.findByText("No documents yet")).toBeTruthy();
    expect(entryButton()).toBeNull();
    expect(screen.queryByRole("region", { name: "Workspace map" })).toBeNull();
    expect(document.querySelector("[data-dm-workspace-map-view]")).toBeNull();
    expect(getRememberedLandingLens(EMPTY)).toBe("map");
  });

  it("shows the partial banner and the refresh-failed notice in both views", async () => {
    let calls = 0;
    const { store } = renderLens("01WSMAPV0000000000000000I", {
      rootGet: () => {
        calls += 1;
        return calls === 1
          ? json(rootMap({ partial: true }))
          : json(
              {
                code: "server_error",
                action: classifyError("server_error").action,
                message: "The map sweep fell over.",
                retryable: classifyError("server_error").retryable,
              },
              500
            );
      },
    });
    await screen.findByRole("heading", { level: 1, name: "notes" });
    expect(document.querySelector("[data-dm-map-partial]")).not.toBeNull();
    await act(async () => {
      await store.refresh();
    });
    expect(document.querySelector('[data-dm-map-notice="refresh-failed"]')).not.toBeNull();

    await openMap();
    expect(screen.getByRole("region", { name: "Workspace map" })).toBeTruthy();
    expect(document.querySelector("[data-dm-map-partial]")).not.toBeNull();
    expect(document.querySelector('[data-dm-map-notice="refresh-failed"]')).not.toBeNull();
    // A second failed refresh paints it again inside the view.
    await act(async () => {
      store.dismissNotice();
    });
    expect(document.querySelector('[data-dm-map-notice="refresh-failed"]')).toBeNull();
    await act(async () => {
      await store.refresh();
    });
    expect(document.querySelector('[data-dm-map-notice="refresh-failed"]')).not.toBeNull();
    expect(screen.getByRole("region", { name: "Workspace map" })).toBeTruthy();
  });

  it("the root crumb returns from a drill-in to the view it was entered from", async () => {
    const MAPWS = "01WSMAPV0000000000000000J";
    renderLens(MAPWS, {
      routes: [specsMapHandler(MAPWS)],
    });
    await screen.findByRole("heading", { level: 1, name: "notes" });
    await openMap();
    const heading = screen.getByRole("heading", { level: 2, name: "Workspace map" });
    expect(document.activeElement).toBe(heading);
    await act(async () => {
      fireEvent.click(within(screen.getByRole("region", { name: "Folders" })).getByRole("button", { name: /specs\// }));
    });
    await screen.findByRole("heading", { level: 2, name: "specs" });
    (document.activeElement as HTMLElement | null)?.blur();
    await act(async () => {
      fireEvent.click(
        within(screen.getByRole("navigation", { name: "Map location" })).getByRole("button", { name: "notes" })
      );
    });
    const back = await screen.findByRole("heading", { level: 2, name: "Workspace map" });
    expect(screen.getByRole("region", { name: "Documents" })).toBeTruthy();
    // Navigation moved no focus.
    expect(document.activeElement).not.toBe(back);
    cleanup();

    // From the landing, the crumb returns to the landing.
    const LANDWS = "01WSMAPV0000000000000000K";
    renderLens(LANDWS, {
      routes: [specsMapHandler(LANDWS)],
    });
    await screen.findByRole("heading", { level: 1, name: "notes" });
    await act(async () => {
      fireEvent.click(within(screen.getByRole("region", { name: "Folders" })).getByRole("button", { name: /specs\// }));
    });
    await screen.findByRole("heading", { level: 2, name: "specs" });
    await act(async () => {
      fireEvent.click(
        within(screen.getByRole("navigation", { name: "Map location" })).getByRole("button", { name: "notes" })
      );
    });
    await screen.findByRole("heading", { level: 1, name: "notes" });
    expect(entryButton()).not.toBeNull();
    expect(screen.queryByRole("region", { name: "Workspace map" })).toBeNull();
    expect(document.querySelector("[data-dm-recent-docs]")).not.toBeNull();
  });
});
