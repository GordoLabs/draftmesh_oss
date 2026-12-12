// Issue #139 — binary documents through the MCP door.
//
// The adapter's contract for a binary-format document: read tools answer a
// BOUNDED metadata envelope (never bytes, never base64 — tool results land
// verbatim in an agent's context window), save_doc carries `contentBase64`
// through to the store untouched (the store owns the discipline rule), and
// the marker pre-gate refuses binary formats before any store round trip.

import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { BinaryReadResult } from "@draftmesh/engine/docs/doc-store";
import { binaryContentHash } from "@draftmesh/engine/docs/content-hash";
import { createDraftmeshMcpServer } from "../src/server.js";
import type { McpSurface } from "../src/surface.js";
import { createFakeSurface, WS_ID } from "./fake-surface.js";

const ZIP_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x89, 0xff, 0xfe, 0x00]);

const BINARY_READ: BinaryReadResult = {
  encoding: "binary",
  path: "report.docx",
  bytes: ZIP_BYTES,
  byteSize: ZIP_BYTES.byteLength,
  versionId: "v-bin",
  contentHash: binaryContentHash(ZIP_BYTES),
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

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>
): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

describe("read tools on a binary document", () => {
  it("read_doc answers the bounded metadata envelope — no bytes, no base64, no markers", async () => {
    const result = await withClient(createFakeSurface({ binaryRead: BINARY_READ }), (client) =>
      call(client, "read_doc", { workspaceId: WS_ID, path: "report.docx" })
    );
    expect(payload(result)).toEqual({
      path: "report.docx",
      encoding: "binary",
      byteSize: ZIP_BYTES.byteLength,
      versionId: "v-bin",
      contentHash: binaryContentHash(ZIP_BYTES),
    });
  });

  it("read_doc_version answers the same envelope shape for a prior version", async () => {
    const result = await withClient(createFakeSurface({ binaryRead: BINARY_READ }), (client) =>
      call(client, "read_doc_version", {
        workspaceId: WS_ID,
        path: "report.docx",
        versionId: "v-0",
      })
    );
    expect(payload(result)).toEqual({
      path: "report.docx",
      versionId: "v-0",
      encoding: "binary",
      byteSize: ZIP_BYTES.byteLength,
      contentHash: binaryContentHash(ZIP_BYTES),
    });
  });
});

describe("save_doc content shapes", () => {
  it("carries contentBase64 through to the store untouched", async () => {
    const surface = createFakeSurface();
    const b64 = Buffer.from(ZIP_BYTES).toString("base64");
    await withClient(surface, (client) =>
      call(client, "save_doc", { workspaceId: WS_ID, path: "report.docx", contentBase64: b64 })
    );
    expect(surface.saveCalls).toHaveLength(1);
    const body = surface.saveCalls[0]!.body;
    expect(body.contentBase64).toBe(b64);
    expect(body.content).toBeUndefined();
    expect(body.baseVersionId).toBe("");
  });

  it("still carries plain content for text saves", async () => {
    const surface = createFakeSurface();
    await withClient(surface, (client) =>
      call(client, "save_doc", { workspaceId: WS_ID, path: "spec.md", content: "# Spec v2\n" })
    );
    expect(surface.saveCalls).toHaveLength(1);
    expect(surface.saveCalls[0]!.body.content).toBe("# Spec v2\n");
    expect(surface.saveCalls[0]!.body.contentBase64).toBeUndefined();
  });
});

describe("marker pre-gate", () => {
  it("refuses add_comment on a binary format before any store round trip", async () => {
    const surface = createFakeSurface();
    const result = await withClient(surface, (client) =>
      call(client, "add_comment", {
        workspaceId: WS_ID,
        path: "report.docx",
        baseVersionId: "v-bin",
        anchor: { quote: "PK", spliceByteOffset: 2 },
        text: "no",
      })
    );
    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({ code: "unsupported_format" });
    // The refusal happened BEFORE resolve/store: no marker call was recorded.
    expect(surface.addMarkerCalls).toHaveLength(0);
  });
});
