// ---------------------------------------------------------------------------
// read_workspace_map (issue #246) and read_doc { section } as MCP tools.
//
// The extraction, tree and rendering rules are the engine's, pinned by
// packages/engine/test/workspace-map.test.ts. Asserted here is the adapter's
// half: the tool is advertised on every door, its schema is closed, it
// resolves the store WORKSPACE-grained (a doc-scoped grant fails closed as
// it does for list_docs), the markdown rendering is served as the text block
// itself (not JSON-escaped), json format is the /v1 object, the host cache is
// used when supplied, engine refusals reach the agent as the shared
// envelope, and the instructions steer an agent to the map first.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { WorkspaceMapResponse } from "@draftmesh/contracts";
import { createMemoryWorkspaceMapStore } from "@draftmesh/engine/docs/workspace-map";
import { chunkDoc, chunkTextHash, type StoredIndex } from "@draftmesh/engine/docs/semantic-index";
import { createDraftmeshMcpServer, MCP_READ_TOOL_NAMES, MCP_WRITE_TOOL_NAMES } from "../src/server.js";
import type { McpSurface } from "../src/surface.js";
import {
  createFakeSurface,
  DOC_LIST_PAGE,
  READ_RESULT,
  WORKSPACES,
  WS_ID,
  type FakeSurface,
} from "./fake-surface.js";

const CORPUS: Record<string, string> = {
  "README.md":
    "# Product docs\n\nThe home for product context, decisions and specs, read and written through the product itself.\n",
  "specs/alpha-design.md":
    "# Alpha design\n\nHow alpha is built: the seams it rides, the decisions it makes and what it leaves for later.\n\n## Problem\n\nAlpha is missing.\n\n## Decision\n\nBuild alpha.\n",
  "specs/beta-design.md": "# Beta design\n\n## Scope\n\nBeta only.\n",
  "plans/2026-09-01-alpha.md": "# Alpha plan\n",
};

async function withClient<T>(surface: McpSurface, fn: (client: Client) => Promise<T>): Promise<T> {
  const server = createDraftmeshMcpServer(surface, { name: "draftmesh", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-harness", version: "0.0.0" });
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
    async (client) =>
      (await client.callTool({ name, arguments: { workspaceId: WS_ID, ...args } })) as CallToolResult
  );
}

describe("read_workspace_map", () => {
  it("is a base read tool, advertised on every door, with a closed schema", async () => {
    expect(MCP_READ_TOOL_NAMES).toContain("read_workspace_map");
    const tool = await withClient(createFakeSurface(), async (client) =>
      (await client.listTools()).tools.find((t) => t.name === "read_workspace_map")
    );
    expect(tool).toBeDefined();
    expect(tool?.inputSchema.additionalProperties).toBe(false);
    // #943: `changedSince` is advertised only where a change source serves it
    // (the "describes changedSince per door" case below).
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual([
      "depth",
      "format",
      "path",
      "workspaceId",
    ]);
  });

  it("resolves the store WORKSPACE-grained and serves the markdown as the text block", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS });
    const result = await call(surface, "read_workspace_map", {});
    expect(result.isError).not.toBe(true);
    expect(surface.resolveCalls).toEqual([{ workspaceId: WS_ID, ctx: { approvedVersionsRead: true } }]);

    const md = text(result);
    // Plain markdown, not a JSON string carrying escaped newlines.
    expect(md.startsWith("# Workspace map: /")).toBe(true);
    expect(md).toContain("- [Product docs](README.md): The home for product context");
    expect(md).toContain("- **specs/** — 2 docs");
    expect(md).toContain("- **plans/** — 1 doc");
    // Depth 1: folder contents stay collapsed.
    expect(md).not.toContain("alpha-design.md");
  });

  it("opens a folder by path and a document's outline by its path", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS });
    const folder = text(await call(surface, "read_workspace_map", { path: "specs" }));
    expect(folder).toContain("- [Alpha design](specs/alpha-design.md): How alpha is built");
    expect(folder).toContain("- [Beta design](specs/beta-design.md)");

    const outline = text(
      await call(surface, "read_workspace_map", { path: "specs/alpha-design.md" })
    );
    expect(outline).toContain("# Alpha design");
    expect(outline).toContain("- Problem — `problem`");
    expect(outline).toContain("- Decision — `decision`");
  });

  it("serves the /v1 object for format json", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS });
    const body = JSON.parse(
      text(await call(surface, "read_workspace_map", { format: "json", depth: 2 }))
    ) as WorkspaceMapResponse;
    expect(body.kind).toBe("directory");
    expect(body.docCount).toBe(4);
    expect(body.markdown).toBeUndefined();
    expect(body.directory?.directories.map((d) => [d.path, d.expanded])).toEqual([
      ["plans", true],
      ["specs", true],
    ]);
  });

  it("carries a document's rows and links in and out on the doc-scoped answer only (#1174 D8)", async () => {
    const surface = createFakeSurface({
      searchCorpus: {
        "w7/decision-log.md": "# Log\n\n| ID | Decision |\n| --- | --- |\n| D-004 | IP67 wording |\n",
        "w7/datasheet.md": "# Datasheet\n\nIP67 per [D-004](decision-log.md#D-004).\n",
      },
    });
    const log = JSON.parse(
      text(await call(surface, "read_workspace_map", { path: "w7/decision-log.md", format: "json" }))
    ) as WorkspaceMapResponse;
    expect(log.document?.rows?.map((r) => r.key)).toEqual(["D-004"]);
    expect(log.document?.links?.in.map((l) => [l.source, l.fragment])).toEqual([["w7/datasheet.md", "D-004"]]);
    const sheet = JSON.parse(
      text(await call(surface, "read_workspace_map", { path: "w7/datasheet.md", format: "json" }))
    ) as WorkspaceMapResponse;
    expect(sheet.document?.links?.out.map((l) => [l.target, l.state])).toEqual([["w7/decision-log.md", "unpinned"]]);
    const md = text(await call(surface, "read_workspace_map", { path: "w7/decision-log.md" }));
    expect(md).toContain("## Linked from");
    const folder = text(await call(surface, "read_workspace_map", { path: "w7", format: "json" }));
    expect(folder).not.toContain('"links"');
    expect(folder).not.toContain('"rows"');
  });

  it("uses the host's cache when supplied, so a second call reads nothing", async () => {
    const store = createMemoryWorkspaceMapStore();
    const surface = createFakeSurface({ searchCorpus: CORPUS, workspaceMap: store });
    await call(surface, "read_workspace_map", {});
    expect(await store.load(WS_ID)).not.toBeNull();
    const before = surface.reads.length;
    await call(surface, "read_workspace_map", {});
    expect(surface.reads.length).toBe(before);
  });

  it("answers changedSince from the surface's change source, with the delta fields on the wire (slice 6b)", async () => {
    const calls: { workspaceId: string; sinceVersionId: string }[] = [];
    const surface = createFakeSurface({
      searchCorpus: CORPUS,
      workspaceChanges: async (workspaceId, sinceVersionId) => {
        calls.push({ workspaceId, sinceVersionId });
        if (sinceVersionId === "nope") {
          return { ok: false, error: { code: "not_found", detail: 'no version "nope" in this workspace\'s history' } };
        }
        return { ok: true, value: { changed: ["specs/beta-design.md", "specs/new.md"] } };
      },
    });

    const md = text(await call(surface, "read_workspace_map", { path: "specs", changedSince: "v-seen" }));
    expect(calls).toEqual([{ workspaceId: WS_ID, sinceVersionId: "v-seen" }]);
    expect(md).toContain("1 changed or new since version v-seen");
    expect(md).toContain("- [Beta design](specs/beta-design.md)");
    expect(md).not.toContain("alpha-design.md");

    const json = JSON.parse(
      text(await call(surface, "read_workspace_map", { format: "json", changedSince: "v-seen" }))
    ) as WorkspaceMapResponse;
    expect(json.changedSince).toBe("v-seen");
    expect(json.changedCount).toBe(1);
    expect(json.docCount).toBe(4);
    expect(json.directory?.docs).toEqual([]);
    expect(json.directory?.directories.find((d) => d.path === "specs")?.docCount).toBe(2);

    const unknown = await call(surface, "read_workspace_map", { changedSince: "nope" });
    expect(unknown.isError).toBe(true);
    expect(text(unknown)).toContain("not_found");
    expect(text(unknown)).toContain("nope");

    // Bad token: refused by the shared parser before the store or the seam is touched.
    const before = calls.length;
    const bad = await call(surface, "read_workspace_map", { changedSince: "has space" });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain("bad_request");
    expect(calls.length).toBe(before);
  });

  it("describes changedSince per door and refuses it where the surface has no change source", async () => {
    const withSeam = createFakeSurface({
      searchCorpus: CORPUS,
      workspaceChanges: async () => ({ ok: true, value: { changed: [] } }),
    });
    const withoutSeam = createFakeSurface({ searchCorpus: CORPUS });

    const described = async (surface: McpSurface) =>
      withClient(surface, async (client) => {
        const tool = (await client.listTools()).tools.find((t) => t.name === "read_workspace_map");
        const props = tool?.inputSchema.properties as Record<string, { description?: string }> | undefined;
        return { tool: tool?.description ?? "", param: props?.changedSince?.description ?? "" };
      });

    const yes = await described(withSeam);
    expect(yes.tool).toContain("Pass `changedSince`");
    expect(yes.tool).not.toContain("not available on this server");
    expect(yes.param).toContain("versionId");

    // #943: a door with no change source no longer advertises the argument
    // (every call with it is refused there) and says nothing about it.
    const no = await described(withoutSeam);
    expect(no.tool).not.toContain("changedSince");
    expect(no.param).toBe("");

    // Still in the ENFORCED schema (one wire shape) — and refused with the engine's reason.
    const refused = await call(withoutSeam, "read_workspace_map", { changedSince: "v1" });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("bad_request");
    expect(text(refused)).toContain("not available on this host");
    expect(withoutSeam.reads).toEqual([]);

    // Without the parameter, both doors answer the same whole map.
    const a = text(await call(withSeam, "read_workspace_map", {}));
    const b = text(await call(withoutSeam, "read_workspace_map", {}));
    expect(a).toBe(b);
    expect(a).not.toContain("since version");
  });

  it("refuses a bad request at the schema and the engine, and passes store refusals through", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS });
    const badDepth = await call(surface, "read_workspace_map", { depth: 9 });
    expect(badDepth.isError).toBe(true);

    const badPath = await call(surface, "read_workspace_map", { path: "../outside" });
    expect(badPath.isError).toBe(true);
    expect(text(badPath)).toContain("bad_request");
    expect(surface.resolveCalls).toEqual([]); // rejected before any store round trip

    const missing = await call(surface, "read_workspace_map", { path: "nope" });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toContain("not_found");

    const denied = createFakeSurface({
      resolveError: { ok: false, error: { code: "not_found" } },
    });
    const refused = await call(denied, "read_workspace_map", {});
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("not_found");
  });

  it("steers an agent to the map before list_docs in the instructions", async () => {
    const instructions = await withClient(createFakeSurface(), async (client) =>
      client.getInstructions()
    );
    expect(instructions).toContain("read_workspace_map");
    expect(instructions?.indexOf("read_workspace_map")).toBeLessThan(
      instructions?.indexOf("list_docs") ?? -1
    );
  });
});

describe("read_doc { section }", () => {
  it("narrows the read to one heading's span with the section's coordinates", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS });
    const result = await call(surface, "read_doc", {
      path: "specs/alpha-design.md",
      section: "problem",
    });
    expect(result.isError).not.toBe(true);
    const body = JSON.parse(text(result)) as {
      content: string;
      section: { slug: string; title: string; start: number; end: number };
      versionId: string;
    };
    expect(body.content).toBe("## Problem\n\nAlpha is missing.\n\n");
    expect(body.section).toMatchObject({ slug: "problem", title: "Problem" });
    expect(body.versionId).toBe("v-1");
    // Still document-grained: the read was authorized for the whole document.
    expect(surface.resolveCalls).toEqual([
      { workspaceId: WS_ID, ctx: { docPath: "specs/alpha-design.md", docOp: "read" } },
    ]);
  });

  it("answers not_found for a slug the document lacks, pointing at the outline", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS });
    const result = await call(surface, "read_doc", {
      path: "specs/alpha-design.md",
      section: "nope",
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("not_found");
    expect(text(result)).toContain("read_workspace_map");
  });
});

// ---------------------------------------------------------------------------
// list_workspaces / list_docs carry what the held map already knows — and
// never sweep for it.
// ---------------------------------------------------------------------------

describe("list_workspaces / list_docs decoration", () => {
  const listed = DOC_LIST_PAGE.docs[0]!;
  // list_workspaces takes no workspaceId (closed schema), so it cannot go
  // through `call`, which adds one. These cases pin the decoration against the
  // /v1 shapes, so they ask for full rows (issue #999: compact is the default,
  // pinned in orientation-payloads.test.ts).
  const listWorkspaces = async (surface: FakeSurface): Promise<unknown> =>
    withClient(surface, async (client) =>
      JSON.parse(text((await client.callTool({ name: "list_workspaces", arguments: { verbose: true } })) as CallToolResult))
    );
  const entry = (title: string, byteSize: number | undefined, modifiedAt: string | undefined) => ({
    title,
    summary: "",
    summarySource: "none" as const,
    headings: [],
    ...(byteSize !== undefined ? { byteSize } : {}),
    ...(modifiedAt !== undefined ? { modifiedAt } : {}),
  });

  it("serves the /v1 shapes untouched when the door holds no map cache", async () => {
    const surface = createFakeSurface();
    expect(await listWorkspaces(surface)).toEqual(WORKSPACES);
    expect(JSON.parse(text(await call(surface, "list_docs", { verbose: true })))).toEqual(DOC_LIST_PAGE);
    expect(surface.reads).toEqual([]);
  });

  it("adds docCount/entryDoc and title from a pre-seeded cache without reading a document", async () => {
    const store = createMemoryWorkspaceMapStore();
    await store.save(WS_ID, {
      version: 1,
      docs: {
        "README.md": entry("Notes", 30, "2026-07-20T00:00:00.000Z"),
        [listed.path]: entry("Spec", listed.byteSize, listed.modifiedAt),
      },
    });
    const surface = createFakeSurface({ workspaceMap: store });

    expect(await listWorkspaces(surface)).toEqual([
      { ...WORKSPACES[0], docCount: 2, entryDoc: "README.md" },
    ]);

    const page = JSON.parse(text(await call(surface, "list_docs", { verbose: true }))) as typeof DOC_LIST_PAGE;
    expect(page).toEqual({
      docs: [{ ...listed, title: "Spec" }],
      nextCursor: DOC_LIST_PAGE.nextCursor,
    });
    // Workspace-grained resolve, exactly as before; and NO document read.
    expect(surface.resolveCalls).toEqual([{ workspaceId: WS_ID, ctx: {} }]);
    expect(surface.reads).toEqual([]);
  });

  it("keeps the last known title when the map entry no longer matches the listing (#448)", async () => {
    // An edit since the entry was built used to withhold the title, so the
    // same document read as its filename until the next sweep. The listing
    // now keeps the entry's title — still from the cache, still no read.
    const store = createMemoryWorkspaceMapStore();
    await store.save(WS_ID, {
      version: 1,
      docs: { [listed.path]: entry("Spec", (listed.byteSize ?? 0) + 1, listed.modifiedAt) },
    });
    const surface = createFakeSurface({ workspaceMap: store });
    const page = JSON.parse(text(await call(surface, "list_docs", { verbose: true }))) as typeof DOC_LIST_PAGE;
    expect(page).toEqual({ docs: [{ ...listed, title: "Spec" }], nextCursor: DOC_LIST_PAGE.nextCursor });
    expect(surface.reads).toEqual([]);
    // docCount is still honest: the map holds one entry, stale or not.
    const workspaces = (await listWorkspaces(surface)) as Array<Record<string, unknown>>;
    expect(workspaces[0]?.docCount).toBe(1);
    expect(workspaces[0]?.entryDoc).toBeUndefined();
  });

  it("never decorates on a grant-only door (decorateListings: false), where the store refuses enumeration", async () => {
    // The cloud standing-agent and task-callback doors: a workspace is listed
    // because the agent holds ONE document grant, its store is pinned to that
    // path (list refused, like pinStoreToPath), and the host map cache — one
    // per host, keyed by workspace id, filled by the OWNER's map reads — is
    // the same one the human door decorates from. Seeded here with the
    // workspace's whole map, the way an owner's read leaves it.
    const store = createMemoryWorkspaceMapStore();
    await store.save(WS_ID, {
      version: 1,
      docs: {
        "README.md": entry("Notes", 30, "2026-07-20T00:00:00.000Z"),
        [listed.path]: entry("Spec", listed.byteSize, listed.modifiedAt),
      },
    });
    const fake = createFakeSurface({ workspaceMap: store });
    const pinned: FakeSurface = {
      ...fake,
      decorateListings: false,
      resolveDocStore: async (workspaceId, ctx) => {
        const resolved = await fake.resolveDocStore(workspaceId, ctx);
        if (!resolved.ok) return resolved;
        return { ok: true, value: { ...resolved.value, list: async () => ({ ok: false, error: { code: "not_found" } }) } };
      },
    };

    // The row is the surface's own, with neither docCount nor entryDoc.
    expect(await listWorkspaces(pinned)).toEqual(WORKSPACES);
    // And the workspace-grained listing fails closed as before.
    const refused = await call(pinned, "list_docs", { verbose: true });
    expect(refused.isError).toBe(true);
    expect(JSON.parse(text(refused))).toMatchObject({ code: "not_found" });
    expect(fake.reads).toEqual([]);

    // The same seeded cache decorates on a door that does not opt out — the
    // opt-out is per DOOR, not a property of the cache.
    expect(await listWorkspaces(fake)).toEqual([{ ...WORKSPACES[0], docCount: 2, entryDoc: "README.md" }]);
  });

  it("says so in the tool descriptions, as optional and only when known", async () => {
    const tools = await withClient(createFakeSurface(), async (client) => (await client.listTools()).tools);
    const lw = tools.find((t) => t.name === "list_workspaces")?.description ?? "";
    const ld = tools.find((t) => t.name === "list_docs")?.description ?? "";
    expect(lw).toContain("Missing");
    expect(lw).toContain("unknown, not empty");
    expect(lw).toContain("docCount");
    expect(lw).toContain("entryDoc");
    expect(ld).toContain("read_workspace_map");
    expect(ld).toContain("title");
  });
});

describe("read_workspace_map with the host's semantic index (slice 3)", () => {
  // A document whose every paragraph is too short to be a lead — "body" on
  // the extraction floor — and the index entry the semantic sweep would hold
  // for it: one vector per chunk, keyed by text hash, and nothing else.
  const ROLLOUT =
    "# Rollout\n\n**Status:** Draft\n\n## Why\n\nShip in three waves. A bad build reaches a tenth first.\n\n" +
    "## Steps\n\nFreeze, cut, wave one.\n";

  function indexFor(content: string, vectors: number[][]): StoredIndex {
    const chunks = chunkDoc(content);
    return {
      modelId: "m",
      docs: {
        "ops/rollout.md": {
          contentHash: "idx:current",
          chunks: chunks.map((c, i) => ({
            start: c.start,
            textHash: chunkTextHash(c.text),
            vector: vectors[i] as number[],
          })),
        },
      },
    };
  }

  it("borrows a representative passage for a weak lead, reading the index for this workspace only", async () => {
    const loads: string[] = [];
    // Three chunks (title+status, Why, Steps); the centroid sits on Steps.
    const index = indexFor(ROLLOUT, [[1, 0, 0], [0, 1, 0], [1, 1, 1]]);
    const surface = createFakeSurface({
      searchCorpus: { "ops/rollout.md": ROLLOUT },
      embeddingIndex: {
        async load(workspaceId) {
          loads.push(workspaceId);
          return index;
        },
      },
    });
    const result = await call(surface, "read_workspace_map", { path: "ops", format: "json" });
    const value = JSON.parse(text(result)) as WorkspaceMapResponse;
    expect(value.directory?.docs[0]).toMatchObject({
      path: "ops/rollout.md",
      summary: "Freeze, cut, wave one.",
      summarySource: "passage",
    });
    expect(loads).toEqual([WS_ID]);
  });

  it("stands on the extraction floor when the door holds no index", async () => {
    const surface = createFakeSurface({ searchCorpus: { "ops/rollout.md": ROLLOUT } });
    const result = await call(surface, "read_workspace_map", { path: "ops", format: "json" });
    const value = JSON.parse(text(result)) as WorkspaceMapResponse;
    expect(value.directory?.docs[0]).toMatchObject({
      summary: "Ship in three waves. A bad build reaches a tenth first.",
      summarySource: "body",
    });
  });
});

// ---------------------------------------------------------------------------
// describe_doc (slice 5): a write tool that lands on the map, never the doc.
// ---------------------------------------------------------------------------

describe("describe_doc", () => {
  // The fake's every text read carries READ_RESULT.contentHash, so after a
  // map sweep that is each entry's hash — the one a describe must name.
  const HASH = READ_RESULT.contentHash;

  it("is a write tool with a closed schema, and is NOT in the instructions", async () => {
    expect(MCP_WRITE_TOOL_NAMES).toContain("describe_doc");
    const { tool, instructions } = await withClient(createFakeSurface(), async (client) => ({
      tool: (await client.listTools()).tools.find((t) => t.name === "describe_doc"),
      instructions: client.getInstructions(),
    }));
    expect(tool).toBeDefined();
    expect(tool?.inputSchema.additionalProperties).toBe(false);
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual([
      "contentHash",
      "path",
      "summary",
      "workspaceId",
    ]);
    expect(tool?.description).toContain("Leave a better one-line map summary after reading");
    expect(tool?.description).toContain("Never changes the document");
    expect(instructions).not.toContain("describe_doc");
  });

  it("promises the summary's lifetime per door: only a durable map cache lasts past a restart", async () => {
    const describeOn = async (surface: McpSurface): Promise<string> =>
      withClient(surface, async (client) =>
        (await client.listTools()).tools.find((t) => t.name === "describe_doc")?.description ?? ""
      );
    // The memory store and no store at all: in-process only. Neither composed
    // host uses the memory store any more (slice 6a gave the cloud host a
    // sealed Postgres row), but a surface built over it is still told the
    // truth about what it keeps.
    for (const surface of [createFakeSurface(), createFakeSurface({ workspaceMap: createMemoryWorkspaceMapStore() })]) {
      const description = await describeOn(surface);
      expect(description).toContain("expires when its content changes or the host restarts.");
    }
    // A durable store — the local daemon's file per workspace AND the cloud
    // host's `doc_map` row, both `durable: true`: the plain promise, with no
    // restart qualifier and no mention of memory.
    const durable = { ...createMemoryWorkspaceMapStore(), durable: true as const };
    const description = await describeOn(createFakeSurface({ workspaceMap: durable }));
    expect(description).toContain("expires when its content changes.");
    expect(description).not.toContain("restart");
    expect(description).not.toContain("until this host next restarts");
    expect(description).not.toContain("memory");
  });

  it("resolves DOCUMENT-grained with the comment op, stamps the agent, and the map shows the line", async () => {
    const store = createMemoryWorkspaceMapStore();
    const surface = createFakeSurface({ searchCorpus: CORPUS, workspaceMap: store });
    await call(surface, "read_workspace_map", {});
    surface.resolveCalls.length = 0;

    const result = await call(surface, "describe_doc", {
      path: "specs/beta-design.md",
      contentHash: HASH,
      summary: "The **beta** design: scope only, for now.",
    });
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(text(result))).toEqual({
      path: "specs/beta-design.md",
      contentHash: HASH,
      summary: "The beta design: scope only, for now.",
      summarySource: "contributed",
    });
    expect(surface.resolveCalls).toEqual([
      { workspaceId: WS_ID, ctx: { docPath: "specs/beta-design.md", docOp: "marker_comment" } },
    ]);
    // Attribution: the session's agent identity, as every other write stamps it.
    const entry = (await store.load(WS_ID))?.docs["specs/beta-design.md"];
    expect(entry?.contributed).toMatchObject({
      summary: "The beta design: scope only, for now.",
      contentHash: HASH,
      author: "test-harness 0.0.0",
      principalId: "agent-test-harness-0.0.0",
      principalKind: "agent",
    });
    // Nothing touched the document.
    expect(surface.saveCalls).toEqual([]);
    expect(surface.addMarkerCalls).toEqual([]);

    const map = text(await call(surface, "read_workspace_map", { path: "specs" }));
    expect(map).toContain("- [Beta design](specs/beta-design.md): The beta design: scope only, for now.");
  });

  it("refuses a stale contentHash with the current hash in the write envelope, storing nothing", async () => {
    const store = createMemoryWorkspaceMapStore();
    const surface = createFakeSurface({ searchCorpus: CORPUS, workspaceMap: store });
    await call(surface, "read_workspace_map", {});
    const result = await call(surface, "describe_doc", {
      path: "specs/beta-design.md",
      contentHash: "hash-stale",
      summary: "Nope.",
    });
    expect(result.isError).toBe(true);
    const envelope = JSON.parse(text(result)) as { code: string; detail?: string };
    expect(envelope.code).toBe("precondition_failed");
    expect(envelope.detail).toContain(HASH);
    expect((await store.load(WS_ID))?.docs["specs/beta-design.md"]?.contributed).toBeUndefined();
  });

  it("refuses a bad summary before any store round trip, and passes store refusals through", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS, workspaceMap: createMemoryWorkspaceMapStore() });
    const empty = await call(surface, "describe_doc", { path: "specs/beta-design.md", contentHash: HASH, summary: "   " });
    expect(empty.isError).toBe(true);
    expect(text(empty)).toContain("bad_request");
    expect(surface.resolveCalls).toEqual([]);

    const denied = createFakeSurface({ resolveError: { ok: false, error: { code: "not_found" } } });
    const refused = await call(denied, "describe_doc", { path: "specs/beta-design.md", contentHash: HASH, summary: "x" });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("not_found");
  });
});
