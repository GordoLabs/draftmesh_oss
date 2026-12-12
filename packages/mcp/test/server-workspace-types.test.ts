// ---------------------------------------------------------------------------
// #257 on the MCP door: workspace kinds, part-of links, and the map's facts
// block.
//
// The facts themselves are the host's (a manifest, or Postgres) and the
// rendering is the engine's. Asserted here is only the adapter's half:
//   - create_workspace carries `kind` (a closed enum) and `partOf` through;
//   - a host's facts builder reaches BOTH map doors — the tool and the
//     `draftmesh://…/map` resource — because they share one engine call, and
//     only at the ROOT scope.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { WorkspaceMapFacts, WorkspaceMapResponse } from "@draftmesh/contracts";
import {
  createDraftmeshMcpServer,
  workspaceMapResourceUri,
} from "../src/server.js";
import type { McpSurface } from "../src/surface.js";
import { createFakeSurface, WS_ID, type FakeSurface } from "./fake-surface.js";

const CORPUS: Record<string, string> = {
  "SKILL.md":
    "---\nname: alpha-skill\ndescription: Draft release notes from a changelog.\n---\n\n# Alpha skill\n\nHow to use it.\n",
  "references/tone.md": "# Tone\n\nPlain words.\n",
};

const FACTS: WorkspaceMapFacts = {
  kind: "skill",
  looksLike: "skill",
  links: [
    { ws: "01J0PARENT0000000000000000", relation: "part_of", direction: "parent", name: "Docs", kind: "project" },
    { ws: "01J0CHILD00000000000000000", relation: "part_of", direction: "child", name: "Deck", kind: "prototype" },
    { ws: "01J0PEER000000000000000000", relation: "related", direction: "peer", name: "Skill docs", kind: "project" },
  ],
  skill: {
    name: "alpha-skill",
    description: "Draft release notes from a changelog.",
    ok: true,
    problems: [],
  },
};

async function withClient<T>(surface: McpSurface, fn: (client: Client) => Promise<T>): Promise<T> {
  const server = createDraftmeshMcpServer(surface, { name: "draftmesh", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-harness", version: "0.0.0" });
  client.onerror = () => {};
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

function text(result: CallToolResult): string {
  const first = result.content[0];
  if (first === undefined || first.type !== "text") throw new Error("expected a text block");
  return first.text;
}

async function call(
  surface: FakeSurface,
  name: string,
  args: Record<string, unknown>
): Promise<CallToolResult> {
  return withClient(
    surface,
    async (client) => (await client.callTool({ name, arguments: args })) as CallToolResult
  );
}

describe("create_workspace with a kind and parents", () => {
  it("passes both through to the host", async () => {
    const surface = createFakeSurface({ createWorkspace: {} });
    const result = await call(surface, "create_workspace", {
      name: "Release notes skill",
      kind: "skill",
      partOf: ["01J0PARENT0000000000000000"],
    });
    expect(result.isError).toBeFalsy();
    expect(surface.createWorkspaceCalls).toEqual([
      { name: "Release notes skill", kind: "skill", partOf: ["01J0PARENT0000000000000000"] },
    ]);
    expect(JSON.parse(text(result))).toMatchObject({ kind: "skill" });
  });

  it("omits both keys entirely when the agent named neither", async () => {
    // Absent must not arrive as `undefined`: a host that spreads its input
    // into a patch would then clear a kind it was never asked about.
    const surface = createFakeSurface({ createWorkspace: {} });
    await call(surface, "create_workspace", { name: "Meeting Notes" });
    expect(surface.createWorkspaceCalls).toEqual([{ name: "Meeting Notes" }]);
    expect(Object.keys(surface.createWorkspaceCalls[0]!)).toEqual(["name"]);
  });

  it("refuses a kind outside the five — the enum is the contract's own", async () => {
    const surface = createFakeSurface({ createWorkspace: {} });
    const result = await call(surface, "create_workspace", { name: "Notes", kind: "notebook" });
    expect(result.isError).toBe(true);
    expect(surface.createWorkspaceCalls).toHaveLength(0);
  });
});

describe("the map's facts block", () => {
  it("is absent on a door that supplies no builder", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS });
    const result = await call(surface, "read_workspace_map", {
      workspaceId: WS_ID,
      format: "json",
    });
    const body = JSON.parse(text(result)) as WorkspaceMapResponse;
    expect(body.facts).toBeUndefined();
  });

  it("reaches read_workspace_map's json body and its markdown", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS, mapFacts: FACTS });
    const json = JSON.parse(
      text(await call(surface, "read_workspace_map", { workspaceId: WS_ID, format: "json" }))
    ) as WorkspaceMapResponse;
    expect(json.facts).toEqual(FACTS);

    const markdown = text(await call(surface, "read_workspace_map", { workspaceId: WS_ID }));
    expect(markdown).toContain("**Kind:** skill — valid");
    expect(markdown).toContain("**name:** alpha-skill");
    expect(markdown).toContain("**description:** Draft release notes from a changelog.");
    expect(markdown).toContain(
      "**Part of:** [Docs](draftmesh://workspaces/01J0PARENT0000000000000000/map) — project"
    );
    expect(markdown).toContain(
      "**Contains:** [Deck](draftmesh://workspaces/01J0CHILD00000000000000000/map) — prototype"
    );
    expect(markdown).toContain(
      "**Related:** [Skill docs](draftmesh://workspaces/01J0PEER000000000000000000/map) — project"
    );
  });

  it("is handed the sweep's own root shape, once, for the workspace asked about", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS, mapFacts: FACTS });
    await call(surface, "read_workspace_map", { workspaceId: WS_ID, format: "json" });
    expect(surface.mapFactsCalls).toHaveLength(1);
    expect(surface.mapFactsCalls[0]!.workspaceId).toBe(WS_ID);
    // Derived by the sweep, which is exactly why the builder is a callback:
    // nothing upstream of the sweep could have known these.
    expect(surface.mapFactsCalls[0]!.root).toEqual({
      looksLike: "skill",
      skill: { name: "alpha-skill", description: "Draft release notes from a changelog." },
    });
  });

  it("rides the ROOT scope only — a folder view asks (for owner provenance, #1086) but carries no facts", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS, mapFacts: FACTS });
    const body = JSON.parse(
      text(
        await call(surface, "read_workspace_map", {
          workspaceId: WS_ID,
          path: "references",
          format: "json",
        })
      )
    ) as WorkspaceMapResponse;
    expect(body.facts).toBeUndefined();
    expect(surface.mapFactsCalls).toHaveLength(1);
    expect(surface.mapFactsCalls[0]!.scope).toBe("references");
  });

  it("reaches the map RESOURCE too — one engine call serves both doors", async () => {
    // The brief's "for free" claim, asserted rather than assumed: the
    // resource handler goes through the same readMap.
    const surface = createFakeSurface({ searchCorpus: CORPUS, mapFacts: FACTS });
    const contents = await withClient(surface, async (client) =>
      (await client.readResource({ uri: workspaceMapResourceUri(WS_ID) })).contents
    );
    const first = contents[0];
    if (first === undefined || !("text" in first)) throw new Error("expected a text resource");
    expect(String(first.text)).toContain("**Kind:** skill — valid");
    expect(surface.mapFactsCalls).toHaveLength(1);
  });
});

describe("the instructions", () => {
  it("tell every door's agent that workspaces carry a kind and links", async () => {
    const instructions = await withClient(createFakeSurface(), async (client) =>
      client.getInstructions()
    );
    expect(instructions).toContain("read_workspace_map shows them");
  });
});
