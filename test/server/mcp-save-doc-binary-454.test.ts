// Issue #454 — MCP save_doc with contentBase64, end to end over the CLOUD
// store (BackendDocStore on the in-memory version-store VersionBackend — no Postgres).
//
// The focus group's PNG saves came back as a bare `bad_request`: the store's
// path gate refused an image asset without naming the rule. #454 made the
// refusal name it; issue #473 then OPENED the door for raster images. Pinned
// here through the real MCP server over the real cloud store:
//   - a PNG saves through save_doc contentBase64, reads back byte-exact via
//     read_asset (whose versionId is the base an overwrite sends), is audited
//     as asset.write, and carries no uiUrl (an asset has no page);
//   - an SVG is still refused, and the tool's error envelope CARRIES the
//     store's detail (the SVG rule, and the formats contentBase64 is for);
//   - a binary DOCUMENT save (.docx) through the same door succeeds, and the
//     committed bytes are exactly the ones sent.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { DocPrincipal, DocStore } from "@draftmesh/engine/docs/doc-store";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { createDraftmeshMcpServer } from "@draftmesh/mcp/server";
import type { McpSurface } from "@draftmesh/mcp/surface";
import { createTestVersionBackend } from "../helpers/version-store-fixture.js";

const WS_ID = "01J0WORKSPACE0000000000454";
const PRINCIPAL: DocPrincipal = {
  principalId: "p-agent-454",
  displayName: "Focus Group Agent",
  email: "agent@example.com",
  principalKind: "user",
};

// A real 1x1 PNG — the focus group's probe payload.
const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
// Bytes that are not valid UTF-8 — a text re-encode anywhere would mangle them.
const DOCX_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x89, 0xff, 0xfe, 0x00, 0x14, 0x00]);

beforeEach(() => {
  resetTipSnapshotCache();
});

let lastAudit: ReturnType<typeof vi.fn> = vi.fn();

async function makeStore(): Promise<DocStore> {
  const backend = createTestVersionBackend({ workspaceId: WS_ID });
  return createBackendDocStore({
    backend,
    maxDocumentBytes: 1_000_000,
    workspaceId: WS_ID,
    audit: { record: (lastAudit = vi.fn(async () => {})), recordRollback: vi.fn(async () => {}) },
    fallbackCommitAuthor: { name: "Agent", email: "row-id@draftmesh.internal" },
  });
}

function surfaceOver(store: DocStore): McpSurface {
  return {
    listWorkspaces: async () => ({ ok: true, value: [] }),
    resolveDocStore: async (workspaceId) =>
      workspaceId === WS_ID ? { ok: true, value: store } : { ok: false, error: { code: "not_found" } },
    principal: () => PRINCIPAL,
  };
}

async function callTool(
  store: DocStore,
  name: string,
  args: Record<string, unknown>
): Promise<CallToolResult> {
  const server = createDraftmeshMcpServer(surfaceOver(store), { name: "draftmesh", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-harness", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return (await client.callTool({ name, arguments: { workspaceId: WS_ID, ...args } })) as CallToolResult;
  } finally {
    await client.close();
  }
}

async function saveDoc(store: DocStore, args: Record<string, unknown>): Promise<CallToolResult> {
  return callTool(store, "save_doc", args);
}

function payload(result: CallToolResult): Record<string, unknown> {
  const first = result.content[0];
  if (first === undefined || first.type !== "text") throw new Error("expected a text content block");
  return JSON.parse(first.text) as Record<string, unknown>;
}

describe("save_doc contentBase64 over the cloud store (issues #454, #473)", () => {
  it("saves a PNG (issue #473): read_asset returns its bytes and the base an overwrite sends", async () => {
    const store = await makeStore();
    const path = "product/focus-group/2026-09-24/screenshots/probe-1x1.png";
    const result = await saveDoc(store, { path, contentBase64: PNG_1X1_B64 });
    expect(result.isError).not.toBe(true);
    const saved = payload(result);
    expect(typeof saved.versionId).toBe("string");
    // An asset has no page in the app; its hash is the raw-bytes rule.
    expect(saved.uiUrl).toBeUndefined();
    expect(saved.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    // Audited as a door write of an image, not a document commit (spec D9).
    expect(lastAudit).toHaveBeenCalledWith(
      { versionId: saved.versionId, changedPaths: [path] },
      { action: "asset.write" }
    );

    const read = await callTool(store, "read_asset", { path });
    expect(read.isError).not.toBe(true);
    const meta = payload(read);
    expect(meta).toMatchObject({ path, contentType: "image/png", contentHash: saved.contentHash, versionId: saved.versionId });
    const image = read.content[1];
    if (image === undefined || image.type !== "image") throw new Error("expected an image block");
    expect(image.data).toBe(PNG_1X1_B64);

    // Still an asset, not a document: never listed.
    const listed = await store.list({ pageSize: 50, cursor: null });
    expect(listed.ok && listed.value.docs).toEqual([]);

    // Overwrite: a missing base is refused, read_asset's versionId is accepted.
    const next = Buffer.concat([Buffer.from(PNG_1X1_B64, "base64"), Buffer.from([0x00])]).toString("base64");
    const unbased = await saveDoc(store, { path, contentBase64: next });
    expect(payload(unbased).code).toBe("base_required");
    const overwrite = await saveDoc(store, { path, contentBase64: next, baseVersionId: meta.versionId });
    expect(overwrite.isError).not.toBe(true);
  });

  it("still refuses an SVG with a bad_request whose detail names the rule", async () => {
    const store = await makeStore();
    const result = await saveDoc(store, {
      path: "diagrams/logo.svg",
      contentBase64: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>").toString("base64"),
    });
    expect(result.isError).toBe(true);
    const envelope = payload(result);
    expect(envelope.code).toBe("bad_request");
    expect(envelope.retryable).toBe(false);
    // The detail is the store's own, forwarded verbatim — not dropped.
    expect(typeof envelope.detail).toBe("string");
    expect(envelope.detail).toMatch(/SVG images cannot be saved/);
    expect(envelope.detail).toContain(".docx, .xlsx, .pptx");
    // Nothing was committed by the refusal.
    const asset = await store.readAssetBytes!("diagrams/logo.svg");
    expect(asset.ok).toBe(false);
  });

  it("refuses bytes that are not the image type the extension names", async () => {
    const store = await makeStore();
    const result = await saveDoc(store, {
      path: "screenshots/probe.jpg",
      contentBase64: PNG_1X1_B64,
    });
    expect(payload(result)).toMatchObject({
      code: "bad_request",
      detail: expect.stringContaining("not a JPEG image"),
    });
  });

  it("names the rule for any unregistered extension too", async () => {
    const store = await makeStore();
    const result = await saveDoc(store, { path: "notes.txt", content: "hello\n" });
    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({
      code: "bad_request",
      detail: expect.stringContaining("not a document format"),
    });
  });

  it("saves a binary document through contentBase64 and commits the exact bytes", async () => {
    const store = await makeStore();
    const b64 = Buffer.from(DOCX_BYTES).toString("base64");
    const result = await saveDoc(store, { path: "reports/q3.docx", contentBase64: b64 });
    expect(result.isError).not.toBe(true);
    const saved = payload(result);
    expect(typeof saved.versionId).toBe("string");

    const read = await store.read("reports/q3.docx");
    expect(read.ok).toBe(true);
    if (!read.ok || read.value.encoding !== "binary") throw new Error("expected a binary read");
    expect(Buffer.from(read.value.bytes).equals(Buffer.from(DOCX_BYTES))).toBe(true);
    expect(read.value.versionId).toBe(saved.versionId);

    // And an overwrite against that base goes through the same door.
    const next = new Uint8Array([...DOCX_BYTES, 0x01]);
    const second = await saveDoc(store, {
      path: "reports/q3.docx",
      contentBase64: Buffer.from(next).toString("base64"),
      baseVersionId: saved.versionId,
    });
    expect(second.isError).not.toBe(true);
    const reread = await store.read("reports/q3.docx");
    if (!reread.ok || reread.value.encoding !== "binary") throw new Error("expected a binary read");
    expect(Buffer.from(reread.value.bytes).equals(Buffer.from(next))).toBe(true);
  });
});
