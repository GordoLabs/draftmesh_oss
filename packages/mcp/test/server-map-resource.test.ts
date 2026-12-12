// ---------------------------------------------------------------------------
// The workspace map as an MCP RESOURCE (issue #246, slice 7a).
//
// The map's rules are the engine's; read_workspace_map's adapter half is
// pinned by server-map.test.ts. Asserted here is only what the resource door
// adds: the templates and the per-workspace entries are advertised, a read
// serves text/markdown that is byte-for-byte the tool's own text block, the
// scoped template opens a folder or a document outline through the SAME
// workspace-grained resolve, and every refusal — an unknown workspace, a
// document-scoped grant, a bad path — reaches the caller as the shared
// envelope (in the JSON-RPC error's data, since a resource read has no
// isError result shape). No prompts capability is ever advertised.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createMemoryWorkspaceMapStore } from "@draftmesh/engine/docs/workspace-map";
import { getCount, getCounterTags } from "@draftmesh/platform/obs/metrics";
import {
  createDraftmeshMcpServer,
  MCP_RESOURCE_NAMES,
  MCP_WORKSPACE_MAP_RESOURCE_TEMPLATE,
  MCP_WORKSPACE_MAP_SCOPE_RESOURCE_TEMPLATE,
  workspaceMapResourceUri,
} from "../src/server.js";
import type { McpSurface } from "../src/surface.js";
import { createFakeSurface, WORKSPACES, WS_ID, type FakeSurface } from "./fake-surface.js";

const CORPUS: Record<string, string> = {
  "README.md":
    "# Product docs\n\nThe home for product context, decisions and specs, read and written through the product itself.\n",
  "specs/alpha-design.md":
    "# Alpha design\n\nHow alpha is built: the seams it rides, the decisions it makes and what it leaves for later.\n\n## Problem\n\nAlpha is missing.\n\n## Decision\n\nBuild alpha.\n",
  "specs/beta-design.md": "# Beta design\n\n## Scope\n\nBeta only.\n",
  "plans/2026-09-01-alpha.md": "# Alpha plan\n",
  "notes/one two.md": "# One two\n\nA path with a space in it, to prove the URI round trip.\n",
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

/** The tool's own markdown for the same scope — the parity bar. */
async function toolMarkdown(surface: FakeSurface, path?: string): Promise<string> {
  return withClient(surface, async (client) =>
    text(
      (await client.callTool({
        name: "read_workspace_map",
        arguments: { workspaceId: WS_ID, ...(path !== undefined ? { path } : {}) },
      })) as CallToolResult
    )
  );
}

async function readResource(
  surface: McpSurface,
  uri: string
): Promise<{ uri: string; mimeType?: string; text?: string }> {
  return withClient(surface, async (client) => {
    const { contents } = await client.readResource({ uri });
    expect(contents).toHaveLength(1);
    return contents[0] as { uri: string; mimeType?: string; text?: string };
  });
}

/** Read and expect the JSON-RPC error, returning the envelope it carries. */
async function readRefused(
  surface: McpSurface,
  uri: string
): Promise<{ code: number; envelope: Record<string, unknown>; message: string }> {
  return withClient(surface, async (client) => {
    try {
      await client.readResource({ uri });
    } catch (err: unknown) {
      if (!(err instanceof McpError)) throw err;
      return { code: err.code, envelope: err.data as Record<string, unknown>, message: err.message };
    }
    throw new Error("expected the read to be refused");
  });
}

describe("the workspace map as a resource", () => {
  it("advertises the resources capability (never prompts) and both templates on every door", async () => {
    await withClient(createFakeSurface(), async (client) => {
      const caps = client.getServerCapabilities();
      expect(caps?.resources).toBeDefined();
      expect(caps?.prompts).toBeUndefined();
      const { resourceTemplates } = await client.listResourceTemplates();
      expect(resourceTemplates.map((t) => [t.name, t.uriTemplate, t.mimeType])).toEqual([
        [MCP_RESOURCE_NAMES[0], MCP_WORKSPACE_MAP_RESOURCE_TEMPLATE, "text/markdown"],
        [MCP_RESOURCE_NAMES[1], MCP_WORKSPACE_MAP_SCOPE_RESOURCE_TEMPLATE, "text/markdown"],
      ]);
    });
    // The same registration on a door with every optional seam absent or
    // present is what "every door" means: the resource needs only the surface.
    await withClient(
      createFakeSurface({
        workspaceMap: createMemoryWorkspaceMapStore(),
        workspaceChanges: async () => ({ ok: true, value: { changed: [] } }),
      }),
      async (client) => {
        expect((await client.listResourceTemplates()).resourceTemplates).toHaveLength(2);
      }
    );
  });

  it("lists one map entry per workspace, named by the workspace path, with no document read", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS });
    const { resources } = await withClient(surface, (client) => client.listResources());
    expect(resources).toEqual([
      {
        uri: workspaceMapResourceUri(WS_ID),
        name: WORKSPACES[0]!.path,
        title: "Workspace map",
        description: expect.stringContaining("table of contents"),
        mimeType: "text/markdown",
      },
    ]);
    expect(workspaceMapResourceUri(WS_ID)).toBe(`draftmesh://workspaces/${WS_ID}/map`);
    // Listing is the surface's workspace list, put through the SAME
    // workspace-grained resolve the read applies (issue #280) — one per
    // workspace, discarded, and nothing read.
    expect(surface.resolveCalls).toEqual([{ workspaceId: WS_ID, ctx: {} }]);
    expect(surface.reads).toEqual([]);
  });

  it("advertises no map a caller cannot read — a listed URI must read (issue #280)", async () => {
    // The hosted agent door lists a workspace because the agent holds a grant
    // IN it, while the map is a workspace-grained read that door refuses.
    // Before #280 the listing handed out exactly the URI the next call denied.
    // The predicate is the read's own resolve, so the two cannot disagree.
    const surface = createFakeSurface({
      resolveError: {
        ok: false,
        error: { code: "forbidden", reason: "agent_enumeration_ceiling", capability: "suggest" },
      },
    });
    const { resources } = await withClient(surface, (client) => client.listResources());
    expect(resources).toEqual([]);
    expect(surface.resolveCalls).toEqual([{ workspaceId: WS_ID, ctx: {} }]);
    expect(surface.reads).toEqual([]);
    // …and the read of the URI it no longer advertises still carries the
    // reasoned refusal, for a caller that kept an old URI.
    const refused = await readRefused(surface, workspaceMapResourceUri(WS_ID));
    expect(refused.envelope).toMatchObject({
      code: "forbidden",
      reason: "agent_enumeration_ceiling",
      capability: "suggest",
    });
  });

  it("advertises nothing, and probes nothing, on a door that declares it serves no map (issue #280)", async () => {
    // The hosted standing-agent and task doors refuse every workspace-grained
    // resolve by construction, and on the standing door that resolve is the
    // AUDITED gate: probing it would write one authz.denied row per granted
    // workspace for a call that opens nothing. So the door says so once, and
    // the listing takes it at its word — no resolve, no read.
    const surface = createFakeSurface({ servesWorkspaceMaps: false });
    const { resources } = await withClient(surface, (client) => client.listResources());
    expect(resources).toEqual([]);
    expect(surface.resolveCalls).toEqual([]);
    expect(surface.reads).toEqual([]);
    // The declaration is about the LISTING; a read of a hand-built URI still
    // goes through the resolve and answers whatever it says.
    const content = await readResource(surface, workspaceMapResourceUri(WS_ID));
    expect(content.mimeType).toBe("text/markdown");
    expect(surface.resolveCalls).toEqual([{ workspaceId: WS_ID, ctx: { approvedVersionsRead: true } }]);
  });

  it("omits a workspace whose probe throws — no raw message, and the listing survives (issue #280)", async () => {
    // A workspace whose readability cannot be established is not advertised
    // (fail closed, like the read), and the throw neither aborts the listing
    // nor reaches the caller as the host's own error text.
    const surface = createFakeSurface({ resolveThrows: true });
    const { resources } = await withClient(surface, (client) => client.listResources());
    expect(resources).toEqual([]);
    expect(surface.resolveCalls).toEqual([{ workspaceId: WS_ID, ctx: {} }]);
    expect(JSON.stringify(resources)).not.toContain("secret detail");
  });

  it("propagates a failing workspace list as the shared envelope", async () => {
    const surface = createFakeSurface({ listWorkspacesError: { ok: false, error: { code: "unauthorized" } } });
    const deniedBefore = getCount("mcp.resource.denied");
    await withClient(surface, async (client) => {
      try {
        await client.listResources();
      } catch (err: unknown) {
        expect(err).toBeInstanceOf(McpError);
        expect((err as McpError).data).toMatchObject({ code: "unauthorized", retryable: false });
        return;
      }
      throw new Error("expected the listing to be refused");
    });
    expect(getCount("mcp.resource.denied")).toBe(deniedBefore + 1);
    expect(getCounterTags("mcp.resource.listed")).toMatchObject({ resource: "workspace_map", outcome: "denied" });
  });

  it("answers a THROWING workspace list with the server_error envelope, never the raw message", async () => {
    // A cloud host's listing throws when its database cannot be reached (the
    // #492 pool's connect timeout). Every other door converts a throw to the
    // shared envelope; resources/list must too, or the SDK forwards the pg
    // text as a JSON-RPC InternalError.
    const raw = "timeout exceeded when trying to connect: secret detail";
    const surface = createFakeSurface({ listWorkspacesThrows: raw });
    const listedBefore = getCount("mcp.resource.listed");
    const refused = await withClient(surface, async (client) => {
      try {
        await client.listResources();
      } catch (err: unknown) {
        if (!(err instanceof McpError)) throw err;
        return err;
      }
      throw new Error("expected the listing to be refused");
    });
    expect(refused.code).toBe(ErrorCode.InternalError);
    expect(refused.data).toMatchObject({ code: "server_error", action: "retry_transient", retryable: true });
    expect(refused.message).toContain((refused.data as { message: string }).message);
    for (const leaked of ["timeout exceeded", "secret detail"]) {
      expect(refused.message).not.toContain(leaked);
      expect(JSON.stringify(refused.data)).not.toContain(leaked);
    }
    // Nothing was probed: a listing that never answered opens no workspace.
    expect(surface.resolveCalls).toEqual([]);
    expect(getCount("mcp.resource.listed")).toBe(listedBefore + 1);
    expect(getCounterTags("mcp.resource.listed")).toMatchObject({ resource: "workspace_map", outcome: "error" });
  });

  it("serves text/markdown that is exactly the tool's default markdown, resolved workspace-grained", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS });
    const expected = await toolMarkdown(surface);
    surface.resolveCalls.length = 0;

    const uri = workspaceMapResourceUri(WS_ID);
    const content = await readResource(surface, uri);
    expect(content.uri).toBe(uri);
    expect(content.mimeType).toBe("text/markdown");
    expect(content.text).toBe(expected);
    expect(content.text?.startsWith("# Workspace map: /")).toBe(true);
    expect(content.text).toContain("- **specs/** — 2 docs");
    // Plain markdown, not a JSON string.
    expect(content.text).not.toMatch(/^\{/u);
    expect(surface.resolveCalls).toEqual([{ workspaceId: WS_ID, ctx: { approvedVersionsRead: true } }]);
  });

  it("scopes to a folder or a document outline through the second template", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS });
    const folder = await readResource(surface, workspaceMapResourceUri(WS_ID, "specs"));
    expect(folder.text).toBe(await toolMarkdown(surface, "specs"));
    expect(folder.text).toContain("- [Alpha design](specs/alpha-design.md): How alpha is built");

    const outline = await readResource(surface, workspaceMapResourceUri(WS_ID, "specs/alpha-design.md"));
    expect(outline.text).toBe(await toolMarkdown(surface, "specs/alpha-design.md"));
    expect(outline.text).toContain("- Problem — `problem`");

    // A path the URI had to percent-encode round-trips to the document.
    const spaced = workspaceMapResourceUri(WS_ID, "notes/one two.md");
    expect(spaced).toBe(`draftmesh://workspaces/${WS_ID}/map/notes/one%20two.md`);
    const spacedOutline = await readResource(surface, spaced);
    expect(spacedOutline.text).toContain("# One two");
    // Every scope read was workspace-grained, like the tool's.
    for (const call of surface.resolveCalls) expect(call).toEqual({ workspaceId: WS_ID, ctx: { approvedVersionsRead: true } });
  });

  it("uses the host's cache when supplied, so a second read reads nothing", async () => {
    const store = createMemoryWorkspaceMapStore();
    const surface = createFakeSurface({ searchCorpus: CORPUS, workspaceMap: store });
    await readResource(surface, workspaceMapResourceUri(WS_ID));
    expect(await store.load(WS_ID)).not.toBeNull();
    const before = surface.reads.length;
    await readResource(surface, workspaceMapResourceUri(WS_ID, "specs"));
    expect(surface.reads.length).toBe(before);
  });

  it("answers an unknown workspace with the shared not_found envelope", async () => {
    const surface = createFakeSurface({ resolveError: { ok: false, error: { code: "not_found" } } });
    const refused = await readRefused(surface, workspaceMapResourceUri("01J0NOSUCHWORKSPACE0000000"));
    expect(refused.code).toBe(ErrorCode.InvalidParams);
    expect(refused.envelope).toMatchObject({ code: "not_found", action: "not_found", retryable: false });
    expect(refused.message).toContain(refused.envelope["message"] as string);
    expect(surface.reads).toEqual([]);
  });

  it("propagates a document-scoped resolve refusal, on the root and on a scope", async () => {
    // A grant pinned to one document cannot reach a whole-workspace map: the
    // store's own resolve says so, and the resource passes that through
    // rather than reimplementing (or bypassing) authorization.
    const surface = createFakeSurface({ resolveError: { ok: false, error: { code: "forbidden" } } });
    const root = await readRefused(surface, workspaceMapResourceUri(WS_ID));
    // Issue #440: a refusal is the server working as designed, not -32603
    // ("internal error") — which told a hosted agent the host had crashed.
    expect(root.code).toBe(ErrorCode.InvalidRequest);
    expect(root.envelope).toMatchObject({ code: "forbidden", retryable: false });

    const scoped = await readRefused(surface, workspaceMapResourceUri(WS_ID, "specs/alpha-design.md"));
    expect(scoped.envelope).toMatchObject({ code: "forbidden" });
    // Both resolves were workspace-grained — never a docPath the grant could match.
    expect(surface.resolveCalls).toEqual([
      { workspaceId: WS_ID, ctx: { approvedVersionsRead: true } },
      { workspaceId: WS_ID, ctx: { approvedVersionsRead: true } },
    ]);
    expect(surface.reads).toEqual([]);
  });

  it("refuses an unsafe or missing scope with the engine's own reasons, and a foreign URI outright", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS });
    const unsafe = await readRefused(surface, `draftmesh://workspaces/${WS_ID}/map/..%2Foutside`);
    expect(unsafe.code).toBe(ErrorCode.InvalidParams);
    expect(unsafe.envelope).toMatchObject({ code: "bad_request" });
    expect(surface.resolveCalls).toEqual([]); // rejected before any store round trip

    const missing = await readRefused(surface, workspaceMapResourceUri(WS_ID, "nope"));
    expect(missing.envelope).toMatchObject({ code: "not_found" });

    // Not a map URI at all: the SDK's own not-found, and nothing of ours ran.
    const before = surface.resolveCalls.length;
    const foreign = await readRefused(surface, "draftmesh://workspaces/x/docs/a.md");
    expect(foreign.code).toBe(ErrorCode.InvalidParams);
    expect(surface.resolveCalls.length).toBe(before);
  });

  it("names the resource in the instructions, right where the map is introduced", async () => {
    const instructions = await withClient(createFakeSurface(), async (client) => client.getInstructions());
    // The map is introduced before the read-only-what-you-need advice that
    // leans on it (worded "Read only what you need" since #869).
    const readAdvice = "Read only what you need";
    expect(instructions).toContain(MCP_WORKSPACE_MAP_RESOURCE_TEMPLATE);
    expect(instructions).toContain(readAdvice);
    expect(instructions).toContain(`read_workspace_map (also ${MCP_WORKSPACE_MAP_RESOURCE_TEMPLATE})`);
    expect(instructions?.indexOf(MCP_WORKSPACE_MAP_RESOURCE_TEMPLATE)).toBeLessThan(
      instructions?.indexOf(readAdvice) ?? -1
    );
  });
});
