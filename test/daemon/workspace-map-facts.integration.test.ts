// #257 D5 — the workspace-facts block on the map, through the hosted test
// host.
//
//   HTTP. `GET /v1/workspaces/{ws}/map` over seeded workspaces:
//      the kind out of the workspace facts store, the part-of links
//      resolved against the caller's own visible list, and — for a skill
//      workspace — the catalog read from `SKILL.md`'s frontmatter by the map
//      SWEEP plus the D3 verdict. Both renderings carry it; only the root
//      scope does.
//
// The MCP door half rode the daemon's own `/v1/mcp` mount, deleted in #1407.

import { describe, it, expect, afterEach } from "vitest";
import type { WorkspaceMapResponse } from "@draftmesh/contracts";
import { startHostedTestHost, type HostedClient, type HostedTestHost } from "./hosted-helpers.js";

/** A valid skill folder: SKILL.md with both catalog keys, and the file it links to. */
const SKILL_MD =
  "---\nname: release-notes\ndescription: Draft release notes from a changelog.\n---\n\n" +
  "# Release notes\n\nFollow [the tone guide](references/tone.md).\n";
const TONE_MD = "# Tone\n\nPlain words, short sentences.\n";

const daemons: HostedTestHost[] = [];

afterEach(async () => {
  for (const d of daemons.splice(0)) await d.close().catch(() => {});
});

interface Harness {
  host: HostedTestHost;
  call: HostedClient;
}

async function startHost(): Promise<Harness> {
  const host = await startHostedTestHost();
  daemons.push(host);
  return { host, call: host.client };
}

let wsCounter = 0;

/** Create a seeded workspace and return its id; `name` is what links render as. */
async function register(
  h: Harness,
  files: Record<string, string>
): Promise<{ ws: string; name: string }> {
  const name = `ws-${++wsCounter}`;
  const ws = await h.host.createWorkspace(name);
  for (const [path, content] of Object.entries(files)) await h.host.seedDoc(ws, path, content);
  return { ws, name };
}

async function patchKind(h: Harness, ws: string, kind: string | null): Promise<void> {
  const res = await h.call("PATCH", `/v1/workspaces/${ws}`, { kind });
  expect(res.status).toBe(200);
}

/** A part-of link written straight to the facts store: no route writes one any more. */
async function link(h: Harness, child: string, parent: string): Promise<void> {
  return h.host.workspaceFacts.link(child, parent, {
    principalId: h.host.principal.principalId,
    organizationId: h.host.principal.organizationId,
  });
}

async function mapJson(h: Harness, ws: string, query = ""): Promise<WorkspaceMapResponse> {
  const res = await h.call("GET", `/v1/workspaces/${ws}/map?format=json${query}`);
  expect(res.status).toBe(200);
  return (await res.json()) as WorkspaceMapResponse;
}

async function mapMarkdown(h: Harness, ws: string): Promise<string> {
  const res = await h.call("GET", `/v1/workspaces/${ws}/map`);
  expect(res.status).toBe(200);
  return ((await res.json()) as WorkspaceMapResponse).markdown ?? "";
}

describe("GET /v1/workspaces/{ws}/map — the facts block (#257 D5)", () => {
  it("an untyped workspace answers kind null, no links and no catalog", async () => {
    const h = await startHost();
    const { ws } = await register(h, { "notes.md": "# Notes\n" });
    expect((await mapJson(h, ws)).facts).toEqual({ kind: null, links: [] });
  });

  it("reports a chosen kind and the part-of graph from both ends", async () => {
    const h = await startHost();
    const parent = await register(h, { "README.md": "# Docs\n" });
    const child = await register(h, { "index.html": "<h1>Deck</h1>" });
    await patchKind(h, parent.ws, "project");
    await patchKind(h, child.ws, "prototype");
    await link(h, child.ws, parent.ws);

    const childFacts = (await mapJson(h, child.ws)).facts;
    expect(childFacts?.kind).toBe("prototype");
    expect(childFacts?.links).toEqual([
      { ws: parent.ws, relation: "part_of", direction: "parent", name: parent.name, kind: "project" },
    ]);

    // ONE stored link, rendered from both ends (the direction is the TARGET's
    // role): the parent's own map says Contains.
    expect((await mapJson(h, parent.ws)).facts?.links).toEqual([
      { ws: child.ws, relation: "part_of", direction: "child", name: child.name, kind: "prototype" },
    ]);

    expect(await mapMarkdown(h, child.ws)).toContain(
      `**Part of:** [${parent.name}](draftmesh://workspaces/${parent.ws}/map) — project`
    );
    expect(await mapMarkdown(h, parent.ws)).toContain(
      `**Contains:** [${child.name}](draftmesh://workspaces/${child.ws}/map) — prototype`
    );
  });

  it("a skill workspace carries the catalog the sweep read, and a valid verdict", async () => {
    const h = await startHost();
    const { ws } = await register(h, { "SKILL.md": SKILL_MD, "references/tone.md": TONE_MD });
    await patchKind(h, ws, "skill");

    const facts = (await mapJson(h, ws)).facts;
    expect(facts?.kind).toBe("skill");
    expect(facts?.looksLike).toBe("skill");
    expect(facts?.skill).toEqual({
      name: "release-notes",
      description: "Draft release notes from a changelog.",
      ok: true,
      problems: [],
    });
    expect(await mapMarkdown(h, ws)).toContain("**Kind:** skill — valid");
    expect(await mapMarkdown(h, ws)).toContain("**name:** release-notes");
  });

  it("reports a broken skill's D3 problems, and still serves the map", async () => {
    const h = await startHost();
    const { ws } = await register(h, {
      // No `description`, a name the spec's slug rules reject, and a
      // reference the folder does not contain.
      "SKILL.md": "---\nname: Broken Skill\n---\n\n# Broken\n\nSee [tone](references/tone.md).\n",
    });
    await patchKind(h, ws, "skill");

    const facts = (await mapJson(h, ws)).facts;
    expect(facts?.kind).toBe("skill");
    expect(facts?.skill?.ok).toBe(false);
    expect(facts?.skill?.problems.map((p) => p.code).sort()).toEqual([
      "description_invalid",
      "name_invalid",
      "reference_missing",
    ]);
    expect(await mapMarkdown(h, ws)).toContain("**Kind:** skill — 3 problems");
  });

  it("the catalog rides the CHOSEN kind, never the shape", async () => {
    // A folder that LOOKS like a skill but was never typed one is being
    // offered the kind (D2), not held to its rules.
    const h = await startHost();
    const { ws } = await register(h, { "SKILL.md": SKILL_MD });
    const facts = (await mapJson(h, ws)).facts;
    expect(facts?.looksLike).toBe("skill");
    expect(facts?.kind).toBeNull();
    expect(facts?.skill).toBeUndefined();
  });

  it("rides the root scope only — a folder view and a document outline carry none", async () => {
    const h = await startHost();
    const { ws } = await register(h, { "SKILL.md": SKILL_MD, "references/tone.md": TONE_MD });
    await patchKind(h, ws, "skill");
    expect((await mapJson(h, ws, "&path=references")).facts).toBeUndefined();
    expect((await mapJson(h, ws, "&path=SKILL.md")).facts).toBeUndefined();
  });

  it("a link to a workspace the caller cannot see renders as nothing, never as a bare id", async () => {
    // The caller's visible set is its workspace directory, so a stored link
    // to a workspace outside it is the reachable case: the facts store keeps
    // the id, and the map omits it entirely.
    const h = await startHost();
    const parent = "01HIDDENPARENT000000000000";
    const child = await register(h, { "README.md": "# Child\n" });
    await h.host.workspaceFacts.link(child.ws, parent, {
      principalId: h.host.principal.principalId,
      organizationId: h.host.principal.organizationId,
    });

    const facts = (await mapJson(h, child.ws)).facts;
    expect(facts?.links).toEqual([]);
    expect(await mapMarkdown(h, child.ws)).not.toContain(parent);
  });
});

describe("knowledge facts on the map (#851)", () => {
  it("knowledge facts reach the map without becoming a workspace kind or approval (#851)", async () => {
    const h = await startHost();
    const { ws } = await register(h, {
      "index.md": "---\nokf_version: '0.2'\n---\n# Knowledge\n",
      "metrics/revenue.md": "---\ntype: Metric\nstatus: stable\nstale_after: '2020-01-01T00:00:00Z'\nverified:\n  by: human:reviewer@example.invalid\n  at: '2026-10-01T12:00:00Z'\n---\n# Revenue\n\nRevenue definition.\n",
      "notes.md": "# Notes\n",
    });
    const http = await mapJson(h, ws, "&depth=2");
    expect(http.knowledge).toEqual({ evidence: "declared", version: "0.2" });
    expect(http.facts?.kind).toBeNull();
    expect(http.facts?.looksLike).toBeUndefined();
    const expected = {
      type: "Metric", status: "stable", staleAfter: "2020-01-01T00:00:00Z",
      verification: { count: 1, humanClaim: true },
    };
    expect(http.directory?.directories.find((folder) => folder.path === "metrics")?.docs.find((doc) => doc.path === "metrics/revenue.md")?.knowledge).toEqual(expected);
    expect((await mapJson(h, ws, "&path=metrics")).knowledge).toBeUndefined();
    const outline = await mapJson(h, ws, "&path=metrics/revenue.md");
    expect(outline.knowledge).toBeUndefined();
    expect(outline.document?.knowledge).toEqual(expected);
    const markdown = await mapMarkdown(h, ws);
    expect(markdown).toContain("Knowledge");
  });
});
