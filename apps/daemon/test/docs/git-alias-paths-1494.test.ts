/**
 * Issue #1494: a name git reads as `.git` — behind an HFS-ignorable code
 * point (`ZWNJ.git`, `BOM.GIT`) or as an NTFS short name, file or folder
 * (`git~2`, `notes/GIT~3`) — is refused at every hosted door before anything
 * is committed. A git tree reader refuses a tree that holds one (it would
 * break a git export), and git itself treats one as the repository's own
 * directory on HFS+ or NTFS.
 *
 * One rule (`isSafeRelativePath` / `isRefusedSyncLocation` in
 * `packages/contracts/src/paths.ts`) serves every door, so each door is
 * driven here against the real hosted store: save (a document and an image),
 * rename, import, REST PUT and MCP save_doc. A dot location behind an
 * invisible prefix is the dot-location refusal (#1074), as written plainly.
 */
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { REFUSED_LOCATION_REASON } from "@draftmesh/contracts";
import { createDraftmeshMcpServer } from "@draftmesh/mcp/server";
import type { McpSurface } from "@draftmesh/mcp/surface";
import { createFakeSurface, WS_ID } from "../../../../packages/mcp/test/fake-surface.js";
import { startHostedTestHost, type HostedTestHost } from "../../../../test/daemon/hosted-helpers.js";

const hosts: HostedTestHost[] = [];
afterEach(async () => {
  while (hosts.length > 0) await hosts.pop()?.close().catch(() => {});
});

const principal = { principalId: "01TEST", displayName: "Tester", email: "t@e.local", principalKind: "user" as const };
const NOT_FOUND = { ok: false, error: { code: "not_found" } };
const DOT_REFUSED = { ok: false, error: { code: "path_refused", detail: REFUSED_LOCATION_REASON } };

const ZWNJ = String.fromCharCode(0x200c);
const BOM = String.fromCharCode(0xfeff);
/** Names git reads as `.git`: every door answers not_found, as for `.git` itself. */
const GIT_ALIASES = [`${ZWNJ}.git/x.md`, `${BOM}.GIT/x.md`, `${ZWNJ}git~1/x.md`, "notes/GIT~3/x.md", `docs/.g${ZWNJ}it/x.md`];
/** A dot location behind an invisible prefix: the typed dot-location refusal. */
const HIDDEN_DOT = `${ZWNJ}.claude/x.md`;

/** A PNG the sniffer accepts: the 8-byte signature, then a 1x1 IHDR chunk. */
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00,
  0x1f, 0x15, 0xc4, 0x89,
]);
const PNG_BASE64 = Buffer.from(PNG).toString("base64");

async function freshWorkspace() {
  const host = await startHostedTestHost();
  hosts.push(host);
  const workspaceId = await host.createWorkspace();
  const store = host.docStore(workspaceId);
  const seeded = await store.save("ok.md", { content: "# ok\n", baseVersionId: "" }, principal);
  if (!seeded.ok) throw new Error(`seed: ${JSON.stringify(seeded.error)}`);
  /** The tip: unchanged means nothing was committed. */
  const tip = () => host.backend(workspaceId).head("main");
  return { host, store, tip, workspaceId, v: seeded.value.versionId };
}

describe("a name git reads as .git (#1494)", () => {
  it("is refused by save (document and image) and rename before anything is committed", async () => {
    const { store, tip, v } = await freshWorkspace();
    const before = await tip();

    for (const path of GIT_ALIASES) {
      expect(await store.save(path, { content: "# x\n", baseVersionId: "" }, principal), JSON.stringify(path)).toEqual(NOT_FOUND);
      const image = path.replace(/\.md$/, ".png");
      expect(await store.save(image, { contentBase64: PNG_BASE64, baseVersionId: "" }, principal), JSON.stringify(image)).toEqual(
        NOT_FOUND
      );
      expect(await store.rename({ from: "ok.md", to: path, baseVersionId: v }), JSON.stringify(path)).toEqual(NOT_FOUND);
    }
    // An extensionless file name is a short name too; it is not a document either way.
    for (const path of ["git~2", "notes/GIT~3"]) {
      expect(await store.save(path, { content: "x", baseVersionId: "" }, principal), path).toEqual(NOT_FOUND);
    }
    expect(await store.save(HIDDEN_DOT, { content: "# x\n", baseVersionId: "" }, principal)).toEqual(DOT_REFUSED);
    expect(await store.rename({ from: "ok.md", to: HIDDEN_DOT, baseVersionId: v })).toMatchObject({
      ok: false,
      error: { code: "path_refused" },
    });

    expect(await tip()).toBe(before);
    // Ordinary names that only look close still save.
    for (const path of ["git~1.md", `a${ZWNJ}b.md`, "notes/git.md"]) {
      const saved = await store.save(path, { content: "# fine\n", baseVersionId: "" }, principal);
      expect(saved.ok, path).toBe(true);
    }
  });

  it("is skipped as unsafe_path by an import, with the rest of the archive landing", async () => {
    const { store, workspaceId, host } = await freshWorkspace();
    const encoder = new TextEncoder();
    const paths = [...GIT_ALIASES, HIDDEN_DOT, "notes/GIT~3", "imported.md"];
    const result = await store.importFiles!(
      {
        files: paths.map((path) => {
          const bytes = encoder.encode("# x\n");
          return { path, bytes: bytes.byteLength, read: async () => bytes };
        }),
        message: "import (#1494)",
      },
      principal
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.imported).toEqual(["imported.md"]);
    const skipped = [...result.value.skipped].sort((a, b) => (a.path < b.path ? -1 : 1));
    const expected = paths
      .filter((p) => p !== "imported.md")
      .sort()
      .map((path) => ({ path, reason: "unsafe_path" }));
    expect(skipped).toEqual(expected);
    expect(await host.readDoc(workspaceId, "imported.md")).toBe("# x\n");
  });

  it("is refused over REST, the invisible code point percent-encoded", async () => {
    const { host, tip, workspaceId } = await freshWorkspace();
    const before = await tip();
    for (const path of GIT_ALIASES) {
      const encoded = path.split("/").map(encodeURIComponent).join("/");
      const res = await host.client("PUT", `/v1/workspaces/${workspaceId}/docs/${encoded}`, { content: "# x\n", baseVersionId: "" });
      expect(res.status, JSON.stringify(path)).toBe(404);
    }
    expect(await tip()).toBe(before);
  });

  it("is refused by MCP save_doc", async () => {
    const { store, tip } = await freshWorkspace();
    const before = await tip();
    const surface: McpSurface = {
      ...createFakeSurface(),
      resolveDocStore: async () => ({ ok: true, value: store }),
    };
    const server = createDraftmeshMcpServer(surface, { name: "draftmesh", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "git-alias-1494", version: "0.0.0" });
    client.onerror = () => {};
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      for (const path of [...GIT_ALIASES, HIDDEN_DOT]) {
        const result = (await client.callTool({
          name: "save_doc",
          arguments: { workspaceId: WS_ID, path, content: "# x\n" },
        })) as CallToolResult;
        expect(result.isError, JSON.stringify(path)).toBe(true);
        const text = (result.content[0] as { text: string }).text;
        expect(text, JSON.stringify(path)).toMatch(path === HIDDEN_DOT ? /path_refused/ : /not_found/);
      }
    } finally {
      await client.close();
    }
    expect(await tip()).toBe(before);
  });
});
