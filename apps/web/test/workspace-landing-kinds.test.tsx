// @vitest-environment jsdom
//
// WorkspaceMapView composed with the #257 landing (D2 / D3 / D5): which body
// the landing page leads with, and what a host that knows nothing about kinds
// still renders.
//
// The regression this file exists to prevent is a silent one: every #257 prop
// on the view is OPTIONAL, so a mount that forgets them renders the pre-#257
// page with no type error at all. The first test pins exactly that as the
// intended behaviour rather than an accident.

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocListItem, WorkspaceKind, WorkspaceMapFacts } from "@draftmesh/contracts";
import { WorkspaceMapView } from "../src/ui/workspace-map-view";
import { createWorkspaceMapStore, parseWorkspaceMapFacts, type MapDoc } from "../src/workspaces/workspace-map-store";
import type { DaemonRequest } from "../src/connection/connection-store";
import { wsSummary } from "./helpers";

const WS = "01WSLANDAAAAAAAAAAAAAAAAAA";
const PARENT = "01WSPARENTAAAAAAAAAAAAAAAA";

function doc(path: string, over: Partial<MapDoc> = {}): MapDoc {
  return { path, title: path, summary: "", summarySource: "none", headingCount: 0, ...over };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function rootMap(docs: MapDoc[], facts?: WorkspaceMapFacts, agentGuides?: string[]): unknown {
  return {
    scope: "",
    kind: "directory",
    depth: 1,
    format: "json",
    docCount: docs.length,
    ...(facts !== undefined ? { facts } : {}),
    directory: {
      path: "",
      docCount: docs.length,
      directoryCount: 0,
      ...(agentGuides !== undefined ? { agentGuides } : {}),
      docs,
      directories: [],
      expanded: true,
    },
  };
}

function renderLanding(args: {
  docs: MapDoc[];
  kind?: WorkspaceKind | null;
  facts?: WorkspaceMapFacts;
  withShellProps?: boolean;
  /** #773: the shell's document listing; its PRESENCE opts into the landing. */
  docsList?: DocListItem[];
  /** #773: the root map's agent guides (AGENTS.md / CLAUDE.md). */
  agentGuides?: string[];
}) {
  const request: DaemonRequest = vi.fn(async (path: string) => {
    if (path.includes("/map")) return json(rootMap(args.docs, args.facts, args.agentGuides));
    if (path.includes("doc-frame-token")) return json({ url: "/doc-frame/tok" });
    return json({ content: "", markers: [], versionId: "v1", contentHash: "" });
  }) as never;
  const store = createWorkspaceMapStore({ request });
  const summary = wsSummary({ ws: WS, path: "/Users/maya/thing", kind: args.kind ?? null });
  const shell = args.withShellProps === false
    ? {}
    : {
        summary,
        visibleWorkspaces: [summary, wsSummary({ ws: PARENT, path: "/Users/maya/Docs", kind: "project" as const })],
        request,
        onSetKind: vi.fn(),
        onOpenWorkspace: vi.fn(),
        ...(args.docsList !== undefined ? { docsList: args.docsList } : {}),
      };
  render(
    <WorkspaceMapView store={store} ws={WS} workspaceName="thing" onOpenDoc={vi.fn()} {...shell} />
  );
  return { store, request };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the landing page's body follows the kind", () => {
  it("renders the pre-#257 page when the shell passes none of the new props", async () => {
    renderLanding({ docs: [doc("README.md")], withShellProps: false });
    await waitFor(() => expect(screen.getByText("README.md")).toBeTruthy());
    expect(document.querySelector("[data-dm-workspace-landing-header]")).toBeNull();
  });

  it("a project keeps the map, with the header above it", async () => {
    renderLanding({ docs: [doc("README.md")], kind: "project" });
    await waitFor(() => expect(screen.getByText("README.md")).toBeTruthy());
    expect(document.querySelector('[data-dm-workspace-kind="project"]')).toBeTruthy();
  });

  it("a skill leads with the catalog and the check, not the document list", async () => {
    renderLanding({
      docs: [doc("SKILL.md")],
      kind: "skill",
      facts: {
        kind: "skill",
        links: [],
        skill: { name: "brand-voice", description: "House voice.", ok: true, problems: [] },
      },
    });
    await waitFor(() => expect(screen.getByText("✓ Valid skill")).toBeTruthy());
    expect(screen.getByText("brand-voice")).toBeTruthy();
  });

  it("a dashboard leads with the entry page full-bleed", async () => {
    renderLanding({ docs: [doc("index.html"), doc("data.json")], kind: "dashboard" });
    await waitFor(() => expect(document.querySelector('[data-dm-page-landing="dashboard"]')).toBeTruthy());
    expect(screen.getByRole("complementary", { name: "Data documents" })).toBeTruthy();
  });

  it("a page kind with NO entry page falls back to the map rather than an empty frame", async () => {
    renderLanding({ docs: [doc("a.html"), doc("b.html")], kind: "prototype" });
    await waitFor(() => expect(screen.getByText("a.html")).toBeTruthy());
    expect(document.querySelector("[data-dm-page-landing]")).toBeNull();
    // The header still names the kind — only the BODY falls back.
    expect(document.querySelector('[data-dm-workspace-kind="prototype"]')).toBeTruthy();
  });

  it("the header is the ROOT scope's — walking into a folder shows the folder heading", async () => {
    const { store } = renderLanding({ docs: [doc("README.md")], kind: "project" });
    await waitFor(() => expect(document.querySelector("[data-dm-workspace-landing-header]")).toBeTruthy());
    await store.open(WS, "specs");
    await waitFor(() => expect(document.querySelector("[data-dm-workspace-landing-header]")).toBeNull());
  });

  it("takes the kind from the ROW, and draws no relationship chip from the map's links", async () => {
    renderLanding({
      docs: [doc("README.md")],
      kind: "project",
      facts: { kind: "skill", links: [{ ws: PARENT, relation: "part_of", direction: "parent" }] },
    });
    // The ROW is the authority on kind — the map's `facts.kind` never overrides
    // it (the row is what the picker filters on).
    await waitFor(() => expect(document.querySelector('[data-dm-workspace-kind="project"]')).toBeTruthy());
    // OSS trim: there are no workspace links, so a `links` block on the map
    // renders nothing.
    expect(screen.queryByText("Part of")).toBeNull();
    expect(screen.queryByRole("button", { name: /Part of/ })).toBeNull();
  });

  it("does not read a memory facts block off the map", () => {
    const facts = parseWorkspaceMapFacts({
      kind: "memory",
      memory: { policy: "direct", ceiling: null, effective: "direct" },
    });
    expect(facts?.kind).toBe("memory");
    expect(facts !== undefined && "memory" in facts).toBe(false);
  });

  it("a memory-kind workspace renders the project landing, not a Memory landing", async () => {
    renderLanding({ docs: [doc("MEMORY.md"), doc("README.md")], kind: "memory" });
    await waitFor(() => expect(screen.getByText("README.md")).toBeTruthy());
    expect(screen.getByText("MEMORY.md")).toBeTruthy();
    expect(document.querySelector("[data-dm-memory-landing]")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// #773: the Workspace map entry is offered on the GENERIC landing only. A kind
// landing (Skill, a Dashboard/Prototype with an entry page) draws its
// own body, which the view would not change — the old Folders | Map toggle
// rendered there and did nothing. Every case passes a listing: without one
// `hasDocsList` is false and no kind could offer the button whatever the kind
// check says, so a negative case without it would pass for the wrong reason.
// ---------------------------------------------------------------------------
describe("the Workspace map entry follows the kind (#773)", () => {
  const LISTING: DocListItem[] = [{ path: "README.md" }];

  async function landed(kind: WorkspaceKind): Promise<void> {
    await waitFor(() => expect(document.querySelector("[data-dm-workspace-landing-header]")).toBeTruthy());
    expect(document.querySelector(`[data-dm-workspace-kind="${kind}"]`)).toBeTruthy();
  }

  it("a project with a listing offers the Workspace map button (positive control)", async () => {
    renderLanding({ docs: [doc("README.md")], kind: "project", docsList: LISTING });
    await landed("project");
    expect(screen.getByRole("button", { name: "Workspace map" })).toBeTruthy();
  });

  it("a memory-kind workspace gets the project landing, so it offers the Workspace map button", async () => {
    renderLanding({ docs: [doc("README.md")], kind: "memory", docsList: LISTING });
    await landed("memory");
    expect(screen.getByRole("button", { name: "Workspace map" })).toBeTruthy();
  });

  it("a kind landing offers no Workspace map button: skill, dashboard", async () => {
    renderLanding({ docs: [doc("SKILL.md")], kind: "skill", docsList: LISTING });
    await landed("skill");
    expect(screen.queryByRole("button", { name: "Workspace map" })).toBeNull();
    cleanup();

    // An index.html entry page, so the dashboard's page body really mounts.
    renderLanding({ docs: [doc("index.html"), doc("data.json")], kind: "dashboard", docsList: LISTING });
    await waitFor(() => expect(document.querySelector('[data-dm-page-landing="dashboard"]')).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Workspace map" })).toBeNull();
  });

  it("a skill root with a listing keeps its agent-guides line", async () => {
    renderLanding({
      docs: [doc("SKILL.md"), doc("AGENTS.md")],
      kind: "skill",
      docsList: LISTING,
      agentGuides: ["AGENTS.md"],
    });
    await landed("skill");
    const guides = await waitFor(() => {
      const found = document.querySelector("[data-dm-map-agent-guides]");
      if (found === null) throw new Error("no guides line");
      return found;
    });
    expect(guides.textContent).toContain("AGENTS.md");
    expect(screen.queryByRole("button", { name: "Workspace map" })).toBeNull();
  });
});
