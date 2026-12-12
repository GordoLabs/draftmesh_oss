/**
 * Workspace map route (issue #246), on the hosted test host, no database:
 *   GET /v1/workspaces/{ws}/map?path=&depth=&format=
 *   GET /v1/workspaces/{ws}/docs/{path}?section=
 *
 * Proves the route serves the map the engine builds over the BackendDocStore —
 * titles and summaries extracted from seeded documents, the folder tree,
 * document outlines — that an edit through the host is reflected on the
 * next call, that the map store is written, and that the section read
 * narrows a real document.
 */
import { describe, it, expect, afterEach } from "vitest";
import type { WorkspaceMapResponse } from "@draftmesh/contracts";
import {
  createMemoryWorkspaceMapStore,
  type WorkspaceMapStore,
} from "@draftmesh/engine/docs/workspace-map";
import { startHostedTestHost, type HostedTestHost } from "./hosted-helpers.js";

interface MapHost extends HostedTestHost {
  /** The map store the host serves, for store-level assertions. */
  maps: WorkspaceMapStore;
}

const daemons: HostedTestHost[] = [];

async function startHost(): Promise<MapHost> {
  const maps: WorkspaceMapStore = createMemoryWorkspaceMapStore();
  const host = await startHostedTestHost({ workspaceMap: maps });
  daemons.push(host);
  return Object.assign(host, { maps });
}

afterEach(async () => {
  for (const d of daemons.splice(0)) {
    await d.close().catch(() => {});
  }
});

const SEED: Record<string, string> = {
  "README.md":
    "# Team docs\n\nEverything the team has decided, specified and planned, kept as plain markdown on disk.\n",
  "specs/alpha-design.md":
    "# Alpha design\n\n**Status:** draft\n\nAlpha is the first feature; this spec records the problem it solves and the decision taken to build it.\n\n## Problem\n\nAlpha is missing.\n\n## Decision\n\nBuild alpha.\n",
  "specs/beta-design.md": "# Beta design\n\n## Scope\n\nBeta only.\n",
  "plans/2026-09-01-alpha.md": "# Alpha plan\n",
  "data.json": "{}\n",
};

/** A new workspace holding SEED plus `extra`. */
async function seeded(host: HostedTestHost, extra: Record<string, string> = {}): Promise<string> {
  const ws = await host.createWorkspace("Team docs");
  for (const [path, content] of Object.entries({ ...SEED, ...extra })) await host.seedDoc(ws, path, content);
  return ws;
}

describe("GET /v1/workspaces/{ws}/map", () => {
  it("serves titles, summaries and the folder tree derived from the files on disk", async () => {
    const host = await startHost();
    const client = host.client;
    const ws = await seeded(host);

    const res = await client("GET", `/v1/workspaces/${ws}/map`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as WorkspaceMapResponse;
    expect(body.kind).toBe("directory");
    expect(body.docCount).toBe(5);
    expect(body.partial).toBeUndefined();
    expect(body.directory?.entryDoc).toBe("README.md");
    expect(body.directory?.description).toMatch(/^Everything the team has decided/);
    expect(body.directory?.docs.map((d) => [d.path, d.title])).toEqual([
      ["README.md", "Team docs"],
      ["data.json", "Data"],
    ]);
    expect(body.directory?.directories.map((d) => [d.path, d.docCount, d.expanded])).toEqual([
      ["plans", 1, false],
      ["specs", 2, false],
    ]);
    expect(body.markdown).toContain("# Workspace map: /");
    expect(body.markdown).toContain("- **specs/** — 2 docs");

    // A folder, expanded.
    const specs = (await (await client("GET", `/v1/workspaces/${ws}/map?path=specs&format=json`)).json()) as WorkspaceMapResponse;
    expect(specs.scope).toBe("specs");
    expect(specs.markdown).toBeUndefined();
    const alpha = specs.directory?.docs.find((d) => d.path === "specs/alpha-design.md");
    expect(alpha?.summarySource).toBe("lead");
    expect(alpha?.summary).toMatch(/^Alpha is the first feature/);
    expect(alpha?.headingCount).toBe(3);

    // A document: its outline.
    const outline = (await (await client("GET", `/v1/workspaces/${ws}/map?path=specs/alpha-design.md`)).json()) as WorkspaceMapResponse;
    expect(outline.kind).toBe("document");
    expect(outline.document?.headings.map((h) => h.slug)).toEqual(["alpha-design", "problem", "decision"]);
    expect(outline.markdown).toContain("- Problem — `problem`");

    // The map landed in the host's map store.
    expect(await host.maps.load(ws)).not.toBeNull();
  });

  it("points at AGENTS.md / CLAUDE.md as agent guides on the map and the workspace row", async () => {
    const host = await startHost();
    const client = host.client;
    const ws = await seeded(host, {
      "AGENTS.md": "# Agents\n\nHow agents should behave here.\n",
      "specs/CLAUDE.md": "# Spec rules\n",
    });

    const body = (await (await client("GET", `/v1/workspaces/${ws}/map`)).json()) as WorkspaceMapResponse;
    expect(body.directory?.agentGuides).toEqual(["AGENTS.md"]);
    expect(body.directory?.entryDoc).toBe("README.md");
    expect(body.directory?.directories.find((d) => d.path === "specs")?.agentGuides).toEqual(["specs/CLAUDE.md"]);
    expect(body.markdown).toContain("Read the agent guide: `AGENTS.md` before working in this workspace");

    const rows = (await (await client("GET", "/v1/workspaces")).json()) as { ws: string; agentGuides?: string[] }[];
    expect(rows.find((r) => r.ws === ws)?.agentGuides).toEqual(["AGENTS.md"]);
  });

  it("reflects a save made through the host on the next call", async () => {
    const host = await startHost();
    const client = host.client;
    const ws = await seeded(host);

    await client("GET", `/v1/workspaces/${ws}/map`);
    const create = await client("PUT", `/v1/workspaces/${ws}/docs/specs/gamma-design.md`, {
      content: "# Gamma design\n\nGamma rounds out the set; this is its design, written after alpha and beta shipped.\n",
      baseVersionId: "",
    });
    expect(create.status).toBe(200);

    const after = (await (await client("GET", `/v1/workspaces/${ws}/map?path=specs`)).json()) as WorkspaceMapResponse;
    expect(after.docCount).toBe(6);
    expect(after.directory?.docs.map((d) => d.title)).toContain("Gamma design");
  });

  // #251, end to end through the route: a heading glued to its paragraph is
  // the commonest shape in real documents, and the summary must come from the
  // prose under it. The stamp that makes the rescue reach an already-swept
  // workspace has to be saved with every entry.
  it("summarizes a document whose heading is glued to its paragraph, and persists the extraction stamp", async () => {
    const host = await startHost();
    const client = host.client;
    const ws = await seeded(host, {
      "specs/glued-design.md":
        "# Glued design\n## Story\nAs a reader I want the paragraph under this heading to be the summary, because that is what the document opens with.\n",
    });

    const specs = (await (await client("GET", `/v1/workspaces/${ws}/map?path=specs&format=json`)).json()) as WorkspaceMapResponse;
    const glued = specs.directory?.docs.find((d) => d.path === "specs/glued-design.md");
    expect(glued?.summarySource).toBe("lead");
    expect(glued?.summary).toMatch(/^As a reader I want the paragraph/);
    expect(glued?.summary).not.toContain("Story");

    // The stamp was saved: without it every entry is re-extracted on every
    // sweep for the life of the workspace.
    const stored = (await host.maps.load(ws)) as unknown as {
      docs: Record<string, { extraction?: number; summary: string }>;
    };
    expect(Object.values(stored.docs).every((d) => typeof d.extraction === "number")).toBe(true);
    expect(stored.docs["specs/glued-design.md"]?.summary).toMatch(/^As a reader I want the paragraph/);
  });

  it("rejects bad arguments and unknown workspaces the way the other workspace routes do", async () => {
    const host = await startHost();
    const client = host.client;
    const ws = await seeded(host);

    expect((await client("GET", `/v1/workspaces/${ws}/map?depth=0`)).status).toBe(400);
    expect((await client("GET", `/v1/workspaces/${ws}/map?format=xml`)).status).toBe(400);
    expect((await client("GET", `/v1/workspaces/${ws}/map?path=nope`)).status).toBe(404);
    expect((await client("POST", `/v1/workspaces/${ws}/map`, {})).status).toBe(405);
    expect((await client("GET", `/v1/workspaces/01UNKNOWN0000000000000000/map`)).status).toBe(404);
  });
});

describe("GET /v1/workspaces/{ws}/map?changedSince= (issue #246, slice 6b)", () => {
  // The delta needs a per-workspace change source, which only the deleted
  // local daemon's git capture supplied (#1407 Wave D). The hosted host has
  // none, so the engine refuses `changedSince` rather than passing a full map
  // off as a delta.
  it("refuses changedSince as bad_request on a host with no change source, never serving a full map", async () => {
    const host = await startHost();
    const client = host.client;
    const ws = await seeded(host);
    const seen = (await (await client("GET", `/v1/workspaces/${ws}/docs/specs/beta-design.md`)).json()) as {
      versionId: string;
    };
    expect(seen.versionId).not.toBe("");

    const res = await client("GET", `/v1/workspaces/${ws}/map?path=specs&format=json&changedSince=${seen.versionId}`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string; detail?: string; directory?: unknown };
    expect(body.code).toBe("bad_request");
    expect(body.detail).toContain("changedSince is not available on this host");
    expect(body.directory).toBeUndefined();

    // A malformed token is still the parser's 400.
    expect((await client("GET", `/v1/workspaces/${ws}/map?changedSince=`)).status).toBe(400);
    expect((await client("GET", `/v1/workspaces/${ws}/map?changedSince=a%20b`)).status).toBe(400);
  });
});

describe("list routes after a map read (issue #246)", () => {
  it("lends docCount/entryDoc to GET /v1/workspaces and title to GET …/docs, only from the held map", async () => {
    const host = await startHost();
    const client = host.client;
    const ws = await seeded(host);

    type Row = { ws: string; docCount?: number; entryDoc?: string };
    type Page = { docs: { path: string; byteSize?: number; title?: string }[]; nextCursor: string | null };

    // Before any map exists: the plain listings, nothing guessed.
    const rowsBefore = (await (await client("GET", "/v1/workspaces")).json()) as Row[];
    expect(rowsBefore.find((r) => r.ws === ws)).toMatchObject({ ws });
    expect(rowsBefore.find((r) => r.ws === ws)?.docCount).toBeUndefined();
    expect(rowsBefore.find((r) => r.ws === ws)?.entryDoc).toBeUndefined();
    const pageBefore = (await (await client("GET", `/v1/workspaces/${ws}/docs`)).json()) as Page;
    expect(pageBefore.docs.length).toBe(5);
    expect(pageBefore.docs.every((d) => d.title === undefined)).toBe(true);
    // No map was written by listing.
    expect(await host.maps.load(ws)).toBeNull();

    expect((await client("GET", `/v1/workspaces/${ws}/map`)).status).toBe(200);

    const rowsAfter = (await (await client("GET", "/v1/workspaces")).json()) as Row[];
    expect(rowsAfter.find((r) => r.ws === ws)).toMatchObject({ ws, docCount: 5, entryDoc: "README.md" });
    const pageAfter = (await (await client("GET", `/v1/workspaces/${ws}/docs`)).json()) as Page;
    expect(pageAfter.nextCursor).toBeNull();
    expect(Object.fromEntries(pageAfter.docs.map((d) => [d.path, d.title]))).toEqual({
      "README.md": "Team docs",
      "data.json": "Data",
      "plans/2026-09-01-alpha.md": "Alpha plan",
      "specs/alpha-design.md": "Alpha design",
      "specs/beta-design.md": "Beta design",
    });
  });
});

describe("GET /v1/workspaces/{ws}/docs/{path}?section=", () => {
  it("narrows a real document to one heading's span", async () => {
    const host = await startHost();
    const client = host.client;
    const ws = await seeded(host);

    const res = await client("GET", `/v1/workspaces/${ws}/docs/specs/alpha-design.md?section=decision`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { content: string; section: { slug: string; start: number; end: number } };
    expect(body.content).toBe("## Decision\n\nBuild alpha.\n");
    expect(body.section.slug).toBe("decision");

    expect((await client("GET", `/v1/workspaces/${ws}/docs/specs/alpha-design.md?section=nope`)).status).toBe(404);
    expect((await client("GET", `/v1/workspaces/${ws}/docs/specs/alpha-design.md?section=`)).status).toBe(400);
    expect((await client("GET", `/v1/workspaces/${ws}/docs/data.json?section=x`)).status).toBe(400);
  });
});

describe("PUT /v1/workspaces/{ws}/docs/{path}/summary (issue #246, slice 5)", () => {
  it("stores a contributed line on the map entry, bound to the current contentHash, and never in the file", async () => {
    // Without the save-time tap (#1634), so the last case below can still meet
    // a document the map has no entry for.
    const host = await startHost();
    const client = host.client;
    const ws = await seeded(host);
    expect((await client("GET", `/v1/workspaces/${ws}/map`)).status).toBe(200);
    const before = await host.readDoc(ws, "specs/beta-design.md");

    const read = (await (await client("GET", `/v1/workspaces/${ws}/docs/specs/beta-design.md`)).json()) as {
      contentHash: string;
      versionId: string;
    };

    // 400: shape, then the summary's own rules.
    expect((await client("PUT", `/v1/workspaces/${ws}/docs/specs/beta-design.md/summary`, { summary: "x" })).status).toBe(400);
    expect((await client("PUT", `/v1/workspaces/${ws}/docs/specs/beta-design.md/summary`, { contentHash: read.contentHash, summary: "   " })).status).toBe(400);
    expect((await client("PUT", `/v1/workspaces/${ws}/docs/specs/beta-design.md/summary`, { contentHash: read.contentHash, summary: "x", extra: 1 })).status).toBe(400);
    expect((await client("POST", `/v1/workspaces/${ws}/docs/specs/beta-design.md/summary`, {})).status).toBe(405);

    // 412: a hash that is not the document's current one, with the current one in detail.
    const stale = await client("PUT", `/v1/workspaces/${ws}/docs/specs/beta-design.md/summary`, {
      contentHash: "sha256:stale",
      summary: "Nope.",
    });
    expect(stale.status).toBe(412);
    const staleBody = (await stale.json()) as { code: string; detail?: string };
    expect(staleBody.code).toBe("precondition_failed");
    expect(staleBody.detail).toContain(read.contentHash);

    // 200: the map shows the contribution; the file is untouched.
    const ok = await client("PUT", `/v1/workspaces/${ws}/docs/specs/beta-design.md/summary`, {
      contentHash: read.contentHash,
      summary: "The *beta* design: scope only, for now.",
      author: "Scout",
      principalKind: "agent",
      principalId: "agent-scout",
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      path: "specs/beta-design.md",
      contentHash: read.contentHash,
      summary: "The beta design: scope only, for now.",
      summarySource: "contributed",
    });
    expect(await host.readDoc(ws, "specs/beta-design.md")).toBe(before);
    const specs = (await (await client("GET", `/v1/workspaces/${ws}/map?path=specs&format=json`)).json()) as WorkspaceMapResponse;
    expect(specs.directory?.docs.find((d) => d.path === "specs/beta-design.md")).toMatchObject({
      summary: "The beta design: scope only, for now.",
      summarySource: "contributed",
    });
    // Stored beside the automatic facts, attributed. The host vouches the
    // author: the body's "Scout"/agent claim is stripped, the session
    // principal is stamped.
    const stored = (await host.maps.load(ws)) as unknown as {
      docs: Record<string, { summary: string; summarySource: string; contributed?: { author: string; principalKind: string } }>;
    };
    expect(stored.docs["specs/beta-design.md"]?.summarySource).toBe("body");
    expect(stored.docs["specs/beta-design.md"]?.contributed).toMatchObject({
      author: host.principal.displayName,
      principalKind: "user",
    });

    // An edit through the daemon: the automatic summary shows through on the next map read.
    const saved = await client("PUT", `/v1/workspaces/${ws}/docs/specs/beta-design.md`, {
      content: "# Beta design\n\nBeta rounds out the set; this is its design, written after alpha shipped and before gamma.\n",
      baseVersionId: read.versionId,
    });
    expect(saved.status).toBe(200);
    const after = (await (await client("GET", `/v1/workspaces/${ws}/map?path=specs&format=json`)).json()) as WorkspaceMapResponse;
    expect(after.directory?.docs.find((d) => d.path === "specs/beta-design.md")?.summarySource).toBe("lead");

    // A document the map has not seen yet: 404 with the pointer, not a silent entry.
    const created = await client("PUT", `/v1/workspaces/${ws}/docs/specs/delta-design.md`, {
      content: "# Delta design\n",
      baseVersionId: "",
    });
    expect(created.status).toBe(200);
    const delta = (await (await client("GET", `/v1/workspaces/${ws}/docs/specs/delta-design.md`)).json()) as { contentHash: string };
    const noEntry = await client("PUT", `/v1/workspaces/${ws}/docs/specs/delta-design.md/summary`, {
      contentHash: delta.contentHash,
      summary: "Delta.",
    });
    expect(noEntry.status).toBe(404);
    expect(((await noEntry.json()) as { detail?: string }).detail).toContain("map");
  });
});
