// Issue #167 — image assets through the MCP door (`read_asset`).
//
// The adapter's contract, pinned against the fake surface: the pre-gate runs
// BEFORE any resolve (a non-image or unsafe path never reaches the host), a
// store without the optional `readAssetBytes` seam answers `not_found`
// honestly, the workspace-grained arm mirrors the hosts' `GET …/assets`
// route, and the `docPath` arm resolves document-grained and admits the asset
// only through the citing document's referenced-asset allow-list. Success is
// a metadata text block followed by the protocol's own image block.

import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { binaryContentHash } from "@draftmesh/engine/docs/content-hash";
import { createDraftmeshMcpServer } from "../src/server.js";
import type { McpSurface } from "../src/surface.js";
import { createFakeSurface, WS_ID } from "./fake-surface.js";

// PNG signature + a few high bytes: not valid UTF-8, so a base64 round-trip
// that went through a string decode anywhere would not come back equal.
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x80, 0x00, 0x00, 0x00, 0x57, 0x45]);
const ZIP_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x89, 0xff, 0xfe, 0x00]);
// Issue #168: .svg is an asset now. read_asset hands bytes to an AGENT, not a
// browser, so nothing about the response changes — the door simply accepts it.
const SVG_BYTES = new Uint8Array(
  Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>', "utf8")
);

const ASSETS: Record<string, Uint8Array> = {
  "screenshots/foo.png": PNG_BYTES,
  "photos/cover.jpeg": JPEG_BYTES,
  "photos/hero.webp": WEBP_BYTES,
  "diagrams/flow.svg": SVG_BYTES,
};

/** Documents for the docPath arm: one cites the image, one does not, one is binary. */
const CORPUS: Record<string, string | Uint8Array> = {
  "notes/spec.md":
    "# Spec\n\nSee the screen:\n\n![the screen](../screenshots/foo.png)\n\n" +
    // A well-formed comment marker citing another image must NOT widen the
    // allow-list (the scanner strips parsed markers before scanning).
    '<!-- @draftmesh{"type":"comment","id":"c-1","author":"Reviewer","status":"open",' +
    '"payload":{"text":"![x](../photos/cover.jpeg)"}} -->\n',
  "notes/plain.md": "# Plain\n\nNo images here.\n",
  "report.docx": ZIP_BYTES,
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

function payload(result: CallToolResult): unknown {
  const first = result.content[0];
  if (first === undefined || first.type !== "text") {
    throw new Error("expected a text content block");
  }
  return JSON.parse(first.text);
}

/** The image block a successful read_asset carries second. */
function imageBlock(result: CallToolResult): { data: string; mimeType: string } {
  const second = result.content[1];
  if (second === undefined || second.type !== "image") {
    throw new Error("expected an image content block");
  }
  return { data: second.data, mimeType: second.mimeType };
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>
): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

describe("read_asset — registration", () => {
  it("is listed on a bare surface: the asset door is a per-workspace store fact, never a tools/list gate", async () => {
    const names = await withClient(createFakeSurface(), async (client) =>
      (await client.listTools()).tools.map((t) => t.name)
    );
    expect(names).toContain("read_asset");
  });
});

describe("read_asset — workspace-grained arm", () => {
  it("answers metadata text block + image block, and the base64 round-trips to the fixture bytes", async () => {
    const surface = createFakeSurface({ assetBytes: ASSETS });
    const result = await withClient(surface, (client) =>
      call(client, "read_asset", { workspaceId: WS_ID, path: "screenshots/foo.png" })
    );
    expect(result.isError).toBeFalsy();
    expect(result.content).toHaveLength(2);
    expect(payload(result)).toEqual({
      path: "screenshots/foo.png",
      contentType: "image/png",
      byteSize: PNG_BYTES.byteLength,
      contentHash: binaryContentHash(PNG_BYTES),
    });
    const image = imageBlock(result);
    expect(image.mimeType).toBe("image/png");
    expect(new Uint8Array(Buffer.from(image.data, "base64"))).toEqual(PNG_BYTES);
    // Workspace-grained: the route's own resolve shape, no docPath/docOp.
    expect(surface.resolveCalls).toEqual([{ workspaceId: WS_ID, ctx: {} }]);
    expect(surface.readAssetCalls).toEqual(["screenshots/foo.png"]);
  });

  it("encodes a view into a larger buffer by its byteOffset, not the whole backing buffer", async () => {
    // A store may hand back a subarray (a slice of a pooled read buffer);
    // encoding `bytes.buffer` whole would leak the neighbours' bytes.
    const backing = new Uint8Array([0x00, 0x00, ...PNG_BYTES, 0x00, 0x00]);
    const view = backing.subarray(2, 2 + PNG_BYTES.byteLength);
    const result = await withClient(
      createFakeSurface({ assetBytes: { "screenshots/foo.png": view } }),
      (client) => call(client, "read_asset", { workspaceId: WS_ID, path: "screenshots/foo.png" })
    );
    expect(new Uint8Array(Buffer.from(imageBlock(result).data, "base64"))).toEqual(PNG_BYTES);
    expect(payload(result)).toMatchObject({ byteSize: PNG_BYTES.byteLength });
  });

  it.each([
    ["photos/cover.jpeg", "image/jpeg", JPEG_BYTES],
    ["photos/hero.webp", "image/webp", WEBP_BYTES],
    ["diagrams/flow.svg", "image/svg+xml", SVG_BYTES],
  ])("labels %s as %s in both the text block and the image block", async (path, mime, bytes) => {
    const result = await withClient(createFakeSurface({ assetBytes: ASSETS }), (client) =>
      call(client, "read_asset", { workspaceId: WS_ID, path })
    );
    expect(payload(result)).toMatchObject({ path, contentType: mime, byteSize: bytes.byteLength });
    expect(imageBlock(result).mimeType).toBe(mime);
  });

  it.each([
    ["an unsafe path", "../x.png"],
    ["a document path", "spec.md"],
    ["a non-image extension", "diagram.bmp"],
  ])("refuses %s as not_found BEFORE any resolve call", async (_label, path) => {
    const surface = createFakeSurface({ assetBytes: ASSETS });
    const result = await withClient(surface, (client) =>
      call(client, "read_asset", { workspaceId: WS_ID, path })
    );
    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({ code: "not_found" });
    // The whole point of the pre-gate: the host never learned the path.
    expect(surface.resolveCalls).toHaveLength(0);
    expect(surface.readAssetCalls).toHaveLength(0);
  });

  it("answers not_found from a store that has no readAssetBytes door", async () => {
    // No `assetBytes` ⇒ the fake store has no readAssetBytes at all. Same
    // answer the route gives — the honest "the asset is not here".
    const surface = createFakeSurface();
    const result = await withClient(surface, (client) =>
      call(client, "read_asset", { workspaceId: WS_ID, path: "screenshots/foo.png" })
    );
    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({ code: "not_found" });
    expect(surface.resolveCalls).toHaveLength(1);
  });

  // Issue #1494: an image stored under a name git reads as `.git` behind an
  // invisible code point predates the rule that refuses it, and the store
  // still reads it; the pre-gate is the lookup predicate, so the plain `.git`
  // and `git~1` spellings no door stored never reach a resolve.
  it("reads an image stored under a name #1494 refuses; the plain .git spellings never resolve (#1494)", async () => {
    const kept = "‌.git/foo.png";
    const surface = createFakeSurface({
      assetBytes: { [kept]: PNG_BYTES, ".git/foo.png": PNG_BYTES, "git~1/foo.png": PNG_BYTES },
    });
    await withClient(surface, async (client) => {
      const result = await call(client, "read_asset", { workspaceId: WS_ID, path: kept });
      expect(result.isError).toBeFalsy();
      expect(payload(result)).toMatchObject({ path: kept, contentType: "image/png" });
      expect(new Uint8Array(Buffer.from(imageBlock(result).data, "base64"))).toEqual(PNG_BYTES);
      for (const path of [".git/foo.png", "git~1/foo.png"]) {
        const refused = await call(client, "read_asset", { workspaceId: WS_ID, path });
        expect(payload(refused), path).toMatchObject({ code: "not_found" });
      }
    });
    expect(surface.readAssetCalls).toEqual([kept]);
    expect(surface.resolveCalls).toHaveLength(1);
  });

  it("answers not_found for an image the store does not hold", async () => {
    const result = await withClient(createFakeSurface({ assetBytes: ASSETS }), (client) =>
      call(client, "read_asset", { workspaceId: WS_ID, path: "screenshots/missing.png" })
    );
    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({ code: "not_found" });
  });

  it("answers the shared denied envelope, with no image block and no asset read, when the resolve refuses", async () => {
    // The resolve is the authorization choke-point (spec D2/§5). A refusal
    // there must surface as the ordinary {code, action, message, retryable}
    // envelope — the same vocabulary a human client gets from the route —
    // and must never reach the store's asset door.
    const surface = createFakeSurface({
      assetBytes: ASSETS,
      resolveError: { ok: false, error: { code: "forbidden" } },
    });
    const result = await withClient(surface, (client) =>
      call(client, "read_asset", { workspaceId: WS_ID, path: "screenshots/foo.png" })
    );
    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(1);
    expect(payload(result)).toEqual({
      code: "forbidden",
      action: "forbidden",
      message: "You don't have access to do that",
      retryable: false,
    });
    expect(surface.resolveCalls).toHaveLength(1);
    expect(surface.readAssetCalls).toHaveLength(0);
  });

  it("passes the store's payload_too_large envelope through with its limitMb", async () => {
    const result = await withClient(
      createFakeSurface({
        assetBytes: ASSETS,
        assetReadError: { ok: false, error: { code: "payload_too_large", limitMb: 5 } },
      }),
      (client) => call(client, "read_asset", { workspaceId: WS_ID, path: "screenshots/foo.png" })
    );
    expect(result.isError).toBe(true);
    // The store's limitMb rides the shared envelope's message, exactly as it
    // does for read_doc — the same toErrorEnvelope, no asset-specific shape.
    expect(payload(result)).toEqual({
      code: "payload_too_large",
      action: "too_large",
      message: "Document exceeds the size limit (5 MB)",
      retryable: false,
    });
  });
});

describe("read_asset — docPath arm", () => {
  it("serves an image the document cites, resolving DOCUMENT-grained as a read", async () => {
    const surface = createFakeSurface({ assetBytes: ASSETS, searchCorpus: CORPUS });
    const result = await withClient(surface, (client) =>
      call(client, "read_asset", {
        workspaceId: WS_ID,
        path: "screenshots/foo.png",
        docPath: "notes/spec.md",
      })
    );
    expect(result.isError).toBeFalsy();
    expect(payload(result)).toMatchObject({ path: "screenshots/foo.png", contentType: "image/png" });
    expect(new Uint8Array(Buffer.from(imageBlock(result).data, "base64"))).toEqual(PNG_BYTES);
    // The grant a per-document credential holds is exactly what is checked:
    // the same {docPath, docOp:"read"} shape read_doc resolves with.
    expect(surface.resolveCalls).toHaveLength(1);
    expect(surface.resolveCalls[0]!.ctx).toEqual({ docPath: "notes/spec.md", docOp: "read" });
    expect(surface.readAssetCalls).toEqual(["screenshots/foo.png"]);
  });

  it("answers not_found for an image the document does not cite — even one the store holds", async () => {
    const surface = createFakeSurface({ assetBytes: ASSETS, searchCorpus: CORPUS });
    const result = await withClient(surface, (client) =>
      call(client, "read_asset", {
        workspaceId: WS_ID,
        path: "photos/hero.webp",
        docPath: "notes/plain.md",
      })
    );
    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({ code: "not_found" });
    // Refused at the allow-list, before the store's asset door was touched.
    expect(surface.readAssetCalls).toHaveLength(0);
  });

  it("does not let a comment marker's text widen the allow-list", async () => {
    // notes/spec.md's marker cites photos/cover.jpeg; its prose does not.
    const surface = createFakeSurface({ assetBytes: ASSETS, searchCorpus: CORPUS });
    const result = await withClient(surface, (client) =>
      call(client, "read_asset", {
        workspaceId: WS_ID,
        path: "photos/cover.jpeg",
        docPath: "notes/spec.md",
      })
    );
    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({ code: "not_found" });
    expect(surface.readAssetCalls).toHaveLength(0);
  });

  it("answers not_found when docPath is a binary-format document (it cites nothing)", async () => {
    const surface = createFakeSurface({ assetBytes: ASSETS, searchCorpus: CORPUS });
    const result = await withClient(surface, (client) =>
      call(client, "read_asset", {
        workspaceId: WS_ID,
        path: "screenshots/foo.png",
        docPath: "report.docx",
      })
    );
    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({ code: "not_found" });
    expect(surface.readAssetCalls).toHaveLength(0);
  });

  it("passes a failed document read through untouched", async () => {
    const surface = createFakeSurface({ assetBytes: ASSETS, searchCorpus: CORPUS });
    const result = await withClient(surface, (client) =>
      call(client, "read_asset", {
        workspaceId: WS_ID,
        path: "screenshots/foo.png",
        docPath: "notes/absent.md",
      })
    );
    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({ code: "not_found" });
    expect(surface.readAssetCalls).toHaveLength(0);
  });

  it("still runs the pre-gate first: an unsafe path with a docPath never resolves", async () => {
    const surface = createFakeSurface({ assetBytes: ASSETS, searchCorpus: CORPUS });
    const result = await withClient(surface, (client) =>
      call(client, "read_asset", { workspaceId: WS_ID, path: "../x.png", docPath: "notes/spec.md" })
    );
    expect(payload(result)).toMatchObject({ code: "not_found" });
    expect(surface.resolveCalls).toHaveLength(0);
  });
});
