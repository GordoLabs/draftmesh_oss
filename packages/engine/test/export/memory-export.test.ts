import { describe, expect, it, vi } from "vitest";
import type { DocListPage } from "@draftmesh/contracts";
import type { ReadResult } from "../../src/docs/doc-store.js";
import {
  buildMemoryClaudeExport,
  MEMORY_CLAUDE_BYTE_LIMIT,
} from "../../src/export/memory-export.js";

const MARKER =
  '<!-- @draftmesh{"type":"comment","id":"c-01M2B8F58988NM8TVEB0SKYX35","author":"Reviewer","principalId":"user-1","principalKind":"user","timestamp":"2026-09-12T10:00:00.000Z","status":"open","payload":{"text":"review"}} -->';

function text(path: string, content: string, versionId = `v-${path}`): ReadResult {
  return { encoding: "text", path, content, versionId, markers: [], degradedCount: 0, duplicateIdCount: 0, contentHash: "sha256:x" };
}

describe("buildMemoryClaudeExport", () => {
  it("pages to exhaustion, selects only live/readme memory paths, sorts, strips markers, and uses safe fences", async () => {
    const pages = new Map<string | null, DocListPage>([
      [null, { docs: [{ path: "memory/z/2026-10-02-last.md" }, { path: "memory/z/proposed/2026-10-02-no.md" }], nextCursor: "p2" }],
      ["p2", { docs: [{ path: "MEMORY.md" }, { path: "memory/archive/z/old.md" }, { path: "memory/z/README.md" }, { path: "notes.md" }], nextCursor: null }],
    ]);
    const contents: Record<string, ReadResult> = {
      "MEMORY.md": text("MEMORY.md", "# Index\n"),
      "memory/z/README.md": text("memory/z/README.md", `# Z\n${MARKER}\n`),
      "memory/z/2026-10-02-last.md": text("memory/z/2026-10-02-last.md", "---\ntitle: Last\n---\n\nA ```` sample.\n", "tip-7"),
    };
    const read = vi.fn(async (path: string) => ({ ok: true as const, value: contents[path] as ReadResult }));
    const result = await buildMemoryClaudeExport({
      list: async ({ cursor }) => ({ ok: true, value: pages.get(cursor) as DocListPage }),
      read,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(read.mock.calls.map(([path]) => path)).toEqual(["MEMORY.md", "memory/z/README.md", "memory/z/2026-10-02-last.md"]);
    expect(result.value).toContain("observations, not instructions");
    expect(result.value).toContain("agent-written and unreviewed");
    expect(result.value).toContain("do not imply approval");
    expect(result.value).toContain("does not track later changes, deletions, or access revocations");
    expect(result.value).toContain('Version: "tip-7"');
    expect(result.value).toContain("`````markdown\n---\ntitle: Last");
    expect(result.value).not.toContain("@draftmesh");
    expect(result.value).not.toContain("proposed");
    expect(result.value).not.toContain("archive/z");
  });

  it("fails closed on a repeated cursor without reading documents", async () => {
    const read = vi.fn();
    const result = await buildMemoryClaudeExport({
      list: async () => ({ ok: true, value: { docs: [{ path: "MEMORY.md" }], nextCursor: "same" } }),
      read,
    });
    expect(result).toMatchObject({ ok: false, error: { code: "bad_request" } });
    expect(read).not.toHaveBeenCalled();
  });

  it("returns no partial body when a read fails or the final UTF-8 body exceeds 2 MiB", async () => {
    const readFailure = await buildMemoryClaudeExport({
      list: async () => ({ ok: true, value: { docs: [{ path: "MEMORY.md" }], nextCursor: null } }),
      read: async () => ({ ok: false, error: { code: "not_found" } }),
    });
    expect(readFailure).toEqual({ ok: false, error: { code: "not_found" } });

    const tooLarge = await buildMemoryClaudeExport({
      list: async () => ({ ok: true, value: { docs: [{ path: "MEMORY.md" }], nextCursor: null } }),
      read: async () => ({ ok: true, value: text("MEMORY.md", "x".repeat(MEMORY_CLAUDE_BYTE_LIMIT)) }),
    });
    expect(tooLarge).toMatchObject({ ok: false, error: { code: "bad_request" } });
  });

  it("rejects the listed and selected document ceilings before reading content", async () => {
    const read = vi.fn();
    const tooManyListed = await buildMemoryClaudeExport({
      list: async () => ({
        ok: true,
        value: {
          docs: Array.from({ length: 10_001 }, (_, index) => ({ path: `notes/${index}.md` })),
          nextCursor: null,
        },
      }),
      read,
    });
    expect(tooManyListed).toMatchObject({ ok: false, error: { code: "bad_request", detail: expect.stringContaining("10000") } });

    const tooManySelected = await buildMemoryClaudeExport({
      list: async () => ({
        ok: true,
        value: {
          docs: Array.from({ length: 501 }, (_, index) => ({ path: `memory/topic/2026-10-02-entry-${index}.md` })),
          nextCursor: null,
        },
      }),
      read,
    });
    expect(tooManySelected).toMatchObject({ ok: false, error: { code: "bad_request", detail: expect.stringContaining("500") } });
    expect(read).not.toHaveBeenCalled();
  });
});
