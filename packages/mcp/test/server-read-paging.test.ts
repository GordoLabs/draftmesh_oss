import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMemoryWorkspaceMapStore } from "@draftmesh/engine/docs/workspace-map";
import { createDraftmeshMcpServer } from "../src/server.js";
import { DOC_PAGE_LIMIT, DOC_PAGE_OUTPUT_BYTES, projectDocPage, type PagedTextReadResult } from "../src/read-projection.js";
import type { TextReadResult } from "@draftmesh/engine/docs/doc-store";
import type { McpSurface } from "../src/surface.js";
import { createFakeSurface, READ_RESULT, WORKSPACES, WS_ID, MARKER } from "./fake-surface.js";

const TEXT_READ_RESULT = READ_RESULT as TextReadResult;

async function call(surface: McpSurface, name: string, args: Record<string, unknown>) {
  const server = createDraftmeshMcpServer(surface, { name: "test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(b), client.connect(a)]);
  try {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { type: string; text: string }[];
    let body;
    try { body = JSON.parse(content[0]!.text); }
    catch { body = content[0]!.text; }
    return { isError: result.isError, body };
  } finally { await client.close(); }
}

describe("read_doc opt-in paging", () => {
  it("reassembles large content exactly with full-version facts, without changing ordinary reads", async () => {
    const content = "a".repeat(DOC_PAGE_LIMIT - 1) + "😀" + "b".repeat(DOC_PAGE_LIMIT);
    const surface = createFakeSurface({ searchCorpus: { "large.md": content } });
    const args = { workspaceId: WS_ID, path: "large.md" };
    const whole = (await call(surface, "read_doc", args)).body;
    expect(whole.content).toBe(content);
    expect(whole.nextOffset).toBeUndefined();
    let assembled = "";
    let offset: number | null = 0;
    while (offset !== null) {
      const page = (await call(surface, "read_doc", { ...args, offset })).body as PagedTextReadResult;
      expect(page).toMatchObject({ offset, versionId: whole.versionId, contentHash: whole.contentHash, totalLength: content.length });
      expect(page.pagingHint).toContain("Reassemble all content before save_doc");
      expect(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(page.content)).toBe(false);
      assembled += page.content;
      offset = page.nextOffset;
    }
    expect(assembled).toBe(content);
    expect(surface.resolveCalls.every((c) => c.ctx.docPath === "large.md" && c.ctx.docOp === "read")).toBe(true);
  });

  it("rebases markers once at each page boundary and preserves terminal markers", () => {
    const read = { ...TEXT_READ_RESULT, content: "abcdef", markers: [0, 3, 6].map((spliceByteOffset) => ({ ...MARKER, spliceByteOffset })) };
    const first = projectDocPage(read, 0, 3);
    const last = projectDocPage(read, 3, 3);
    expect(first.ok && first.value.markers.map((m) => m.spliceByteOffset)).toEqual([0]);
    expect(last.ok && last.value.markers.map((m) => m.spliceByteOffset)).toEqual([0, 3]);
    expect(projectDocPage({ ...TEXT_READ_RESULT, content: "😀x" }, 0, 1)).toMatchObject({ ok: true, value: { content: "😀", nextOffset: 2 } });
    expect(projectDocPage({ ...TEXT_READ_RESULT, content: "😀x" }, 1, 1).ok).toBe(false);
    expect(projectDocPage({ ...TEXT_READ_RESULT, content: "" }, 0)).toMatchObject({ ok: true, value: { content: "", nextOffset: null } });
  });

  it("bounds serialized page bytes for escaped and multibyte text", () => {
    for (const content of ["\n".repeat(DOC_PAGE_LIMIT), "界".repeat(DOC_PAGE_LIMIT), "\u0000".repeat(DOC_PAGE_LIMIT)]) {
      let offset = 0;
      let assembled = "";
      while (offset < content.length) {
        const page = projectDocPage({ ...TEXT_READ_RESULT, content }, offset);
        expect(page.ok).toBe(true);
        if (!page.ok) break;
        expect(Buffer.byteLength(JSON.stringify(page.value), "utf8")).toBeLessThanOrEqual(DOC_PAGE_OUTPUT_BYTES);
        expect(page.value.nextOffset).not.toBe(offset);
        assembled += page.value.content;
        offset = page.value.nextOffset ?? content.length;
      }
      expect(assembled).toBe(content);
    }
  });

  it.each([{ offset: -1 }, { offset: 0.5 }, { offset: Number.MAX_SAFE_INTEGER + 1 }, { limit: 0 }, { limit: DOC_PAGE_LIMIT + 1 }, { offset: 0, section: "spec" }])("refuses invalid paging without reading: %j", async (extra) => {
    const surface = createFakeSurface();
    const result = await call(surface, "read_doc", { workspaceId: WS_ID, path: "spec.md", ...extra });
    expect(result.isError).toBe(true);
    expect(surface.reads).toEqual([]);
  });

  it("rejects out-of-document offsets and binary/pointer paging", async () => {
    const surface = createFakeSurface({ searchCorpus: { "spec.md": "abc", "data.pdf": new Uint8Array([1]), "link.gdoc": "{}" } });
    for (const [path, offset] of [["spec.md", 4], ["data.pdf", 0], ["link.gdoc", 0]] as const) {
      expect((await call(surface, "read_doc", { workspaceId: WS_ID, path, offset })).body.code).toBe("bad_request");
    }
  });
});

describe("list_workspaces readable fallback", () => {
  const ulid = "01KWQ8QKVR9ZC8WFSHV8ZMNQH4";
  const row = { ...WORKSPACES[0]!, path: ulid };

  it("uses a cached entry title and marks unnamed without reading a document", async () => {
    const map = createMemoryWorkspaceMapStore();
    await map.save(WS_ID, { version: 1, docs: { "README.md": { title: "Project notes", summary: "", summarySource: "none", headings: [] } } });
    const surface = createFakeSurface({ workspaceMap: map });
    surface.listWorkspaces = async () => ({ ok: true, value: [row] });
    expect((await call(surface, "list_workspaces", {})).body[0]).toMatchObject({ path: "Project notes", unnamed: true });
    expect(surface.reads).toEqual([]);
  });

  it("never reads a hidden map or leaks its title on a grant-only door", async () => {
    const load = vi.fn(async () => { throw new Error("must not load hidden map"); });
    const base = createFakeSurface();
    const surface: McpSurface = { ...base, decorateListings: false, workspaceMap: { load, save: async () => {} }, listWorkspaces: async () => ({ ok: true, value: [row] }) };
    expect((await call(surface, "list_workspaces", {})).body[0]).toMatchObject({ path: "Unnamed workspace", unnamed: true });
    expect(load).not.toHaveBeenCalled();
    expect(base.reads).toEqual([]);
  });

  it("keeps real names and paths, prefers display name, and handles missing or failed caches", async () => {
    const surface: McpSurface = { ...createFakeSurface(), workspaceMap: { load: async () => { throw new Error("offline"); }, save: async () => {} }, listWorkspaces: async () => ({ ok: true, value: [WORKSPACES[0]!, { ...row, path: "Named project" }, { ...row, displayName: "Explicit name" }, { ...row, path: " " }] }) };
    const rows = (await call(surface, "list_workspaces", { verbose: true })).body;
    expect(rows[0]).toEqual(WORKSPACES[0]);
    expect(rows[1]).toEqual({ ...row, path: "Named project" });
    expect(rows[2]).toMatchObject({ path: "Explicit name", unnamed: true });
    expect(rows[3]).toMatchObject({ path: "Unnamed workspace", unnamed: true });
  });
});
