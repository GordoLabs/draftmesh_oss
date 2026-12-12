import { beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { DocStore } from "@draftmesh/engine/docs/doc-store";
import {
  getCount,
  reset as resetMetrics,
} from "@draftmesh/platform/obs/metrics";
import { createDraftmeshMcpServer } from "../src/server.js";
import type { McpSurface } from "../src/surface.js";
import { createFakeSurface, WS_ID } from "./fake-surface.js";

async function call(
  surface: McpSurface,
  name: string,
  args: Record<string, unknown>
): Promise<CallToolResult> {
  const server = createDraftmeshMcpServer(surface, { name: "test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return (await client.callTool({
      name,
      arguments: { workspaceId: WS_ID, ...args },
    })) as CallToolResult;
  } finally {
    await client.close();
  }
}

function withObserver(
  base: McpSurface,
  recordRead: NonNullable<DocStore["recordRead"]>
): McpSurface {
  return {
    ...base,
    async resolveDocStore(workspaceId, ctx) {
      const resolved = await base.resolveDocStore(workspaceId, ctx);
      if (!resolved.ok) return resolved;
      return { ok: true, value: { ...resolved.value, recordRead } };
    },
  };
}

beforeEach(() => resetMetrics());

describe("MCP successful direct-read observer", () => {
  it("records current and historical direct reads with the served version", async () => {
    const recordRead = vi.fn(async () => {});
    const surface = withObserver(createFakeSurface(), recordRead);

    const current = await call(surface, "read_doc", { path: "spec.md" });
    const historical = await call(surface, "read_doc_version", {
      path: "spec.md",
      versionId: "version-old",
    });

    expect(current.isError).toBeFalsy();
    expect(historical.isError).toBeFalsy();
    expect(recordRead.mock.calls).toEqual([
      ["spec.md", "v-1"],
      ["spec.md", "version-old"],
    ]);
  });

  it("does not record a read whose section or page projection fails", async () => {
    const recordRead = vi.fn(async () => {});
    const surface = withObserver(createFakeSurface(), recordRead);

    const missingSection = await call(surface, "read_doc", {
      path: "spec.md",
      section: "missing",
    });
    const invalidPage = await call(surface, "read_doc", {
      path: "spec.md",
      offset: 99,
    });

    expect(missingSection.isError).toBe(true);
    expect(invalidPage.isError).toBe(true);
    expect(recordRead).not.toHaveBeenCalled();
  });

  it("keeps the successful tool result when an unexpected observer rejects", async () => {
    const recordRead = vi.fn(async () => {
      throw new Error("audit observer failed");
    });
    const surface = withObserver(createFakeSurface(), recordRead);

    const result = await call(surface, "read_doc", { path: "spec.md" });

    expect(result.isError).toBeFalsy();
    expect(recordRead).toHaveBeenCalledWith("spec.md", "v-1");
    expect(getCount("audit.write_failed")).toBe(1);
  });

  it("does not record map or search sweeps that happen to call store.read", async () => {
    const recordRead = vi.fn(async () => {});
    const surface = withObserver(
      createFakeSurface({
        searchCorpus: {
          "spec.md": "# Spec\n\nAn audit trail.",
          "notes.md": "# Notes\n\nMore audit details.",
        },
      }),
      recordRead
    );

    expect(
      (await call(surface, "search_docs", { query: "audit", mode: "text" })).isError
    ).toBeFalsy();
    expect(
      (await call(surface, "read_workspace_map", { format: "json" })).isError
    ).toBeFalsy();
    expect(recordRead).not.toHaveBeenCalled();
  });
});
