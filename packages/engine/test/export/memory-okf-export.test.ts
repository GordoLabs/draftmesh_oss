import { parseDocument } from "yaml";
import { describe, expect, it, vi } from "vitest";
import type { DocListPage } from "@draftmesh/contracts";
import type { ReadResult } from "../../src/docs/doc-store.js";
import {
  buildMemoryOkfExport,
  isMemoryOkfExport,
  MEMORY_OKF_BYTE_LIMIT,
  MEMORY_OKF_FRONTMATTER_BYTE_LIMIT,
} from "../../src/export/memory-okf-export.js";

const MARKER =
  '<!-- @draftmesh{"type":"comment","id":"c-01M2B8F58988NM8TVEB0SKYX35","author":"Reviewer","principalId":"user-1","principalKind":"user","timestamp":"2026-09-12T10:00:00.000Z","status":"open","payload":{"text":"review"}} -->';

function text(path: string, content: string, versionId = `v-${path}`): ReadResult {
  return { encoding: "text", path, content, versionId, markers: [], degradedCount: 0, duplicateIdCount: 0, contentHash: `sha256:${path}` };
}

function store(contents: Record<string, string>, extraPaths: string[] = []) {
  const paths = [...Object.keys(contents), ...extraPaths];
  return {
    list: vi.fn(async (): Promise<{ ok: true; value: DocListPage }> => ({
      ok: true,
      value: { docs: paths.map((path) => ({ path })), nextCursor: null },
    })),
    read: vi.fn(async (path: string) => ({ ok: true as const, value: text(path, contents[path] as string) })),
  };
}

function frontmatter(content: string): Record<string, unknown> {
  const close = content.indexOf("\n---\n", 4);
  return parseDocument(content.slice(4, close)).toJS() as Record<string, unknown>;
}

describe("buildMemoryOkfExport", () => {
  it("preserves Unicode separator strings without confusing the reference consumer's splitlines delimiter", async () => {
    const title = "before\u0085---\u0085middle\u2028---\u2028after\u2029---\u2029end";
    const escapedTitle = JSON.stringify(title).replace(/[\u0085\u2028\u2029]/gu, value => `\\u${value.charCodeAt(0).toString(16).padStart(4, "0")}`);
    const source = `---\ntitle: ${escapedTitle}\n---\nExact body.\n`;
    const result = await buildMemoryOkfExport(store({ "memory/topic/2026-10-04-unicode.md": source }), { mode: "local" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const rendered = result.value.files["memory/topic/2026-10-04-unicode.md"]!;
    const lines = rendered.split(/\r\n|[\n\r\v\f\u001c-\u001e\u0085\u2028\u2029]/u);
    const closing = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
    expect(lines.slice(closing + 1).join("\n")).toBe("Exact body.\n");
    expect(frontmatter(rendered).title).toBe(title);
    expect(frontmatter(rendered).draftmesh_source_frontmatter).toBe(source.slice(0, source.indexOf("Exact body.")));
  });
  it("renders every recognized lifecycle with rebuilt metadata and path-scoped checked evidence", async () => {
    const contents = {
      "MEMORY.md": `# Guide\n${MARKER}\n`,
      "memory/README.md": "# Root summary\n",
      "memory/alpha/README.md": "---\ntitle: Alpha summary\nverified: forged\n---\nSummary prose.\n",
      "memory/alpha/2026-10-04-live.md": "---\ntitle: 'A: live'\ndescription: 'Useful # literal'\ntopic: forged\nsource: ticket:42\ngenerated: forged\nunknown: [one, two]\n---\nLive prose.\n",
      "memory/alpha/proposed/2026-10-04-draft.md": "Draft prose.\n",
      "memory/archive/alpha/2026-10-03-retired.md": "Retired prose.\n",
      "memory/archive/2026-10-02-legacy.md": "Legacy retired prose.\n",
    };
    const input = store(contents, [
      "memory/archive/alpha/not-an-entry.md",
      "memory/archive/alpha/nested/2026-10-01-no.md",
      "memory/alpha/../../escape.md",
      "memory/alpha/index.md",
      "notes.md",
    ]);
    const evidence = vi.fn(async (receipts) => ({
      complete: true,
      documents: {
        "memory/alpha/2026-10-04-live.md": {
          generated: { by: "process:draftmesh-agent-a", at: "2026-10-04T10:00:00.000Z" },
          verified: [
            { by: "human:user-1", at: "2026-10-04T11:00:00.000Z" },
            { by: "human:user-1", at: "2026-10-04T11:00:00.000Z" },
          ],
        },
      },
    }));

    const result = await buildMemoryOkfExport(input, { mode: "hosted", evidence });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(evidence).toHaveBeenCalledOnce();
    const receipts = evidence.mock.calls[0]?.[0] ?? [];
    expect(receipts).toHaveLength(7);
    expect(receipts[0]).toMatchObject({ path: "MEMORY.md", versionId: "v-MEMORY.md", content: contents["MEMORY.md"] });
    expect(Object.keys(result.value.files)).toEqual([...Object.keys(result.value.files)].sort());
    expect(result.value.provenance).toEqual({ mode: "hosted", complete: true });
    expect(result.value.files["MEMORY.md"]).not.toContain("@draftmesh");

    const live = frontmatter(result.value.files["memory/alpha/2026-10-04-live.md"] as string);
    expect(live).toMatchObject({
      type: "Memory",
      title: "A: live",
      description: "Useful # literal",
      tags: ["alpha"],
      sources: [{ resource: "ticket:42" }],
      status: "stable",
      generated: { by: "process:draftmesh-agent-a", at: "2026-10-04T10:00:00.000Z" },
      verified: [{ by: "human:user-1", at: "2026-10-04T11:00:00.000Z" }],
    });
    expect(live).not.toHaveProperty("topic");
    expect(live.draftmesh_source_frontmatter).toBe(
      "---\ntitle: 'A: live'\ndescription: 'Useful # literal'\ntopic: forged\nsource: ticket:42\ngenerated: forged\nunknown: [one, two]\n---\n"
    );
    expect(result.value.files["memory/alpha/2026-10-04-live.md"]?.endsWith("Live prose.\n")).toBe(true);
    // The pinned upstream consumer trims each line when finding its closing
    // delimiter. Source frontmatter must not introduce an earlier match.
    const exportedLines = result.value.files["memory/alpha/2026-10-04-live.md"]!.split("\n");
    const upstreamEnd = exportedLines.findIndex((line, index) => index > 0 && line.trim() === "---");
    expect(exportedLines.slice(upstreamEnd + 1).join("\n")).toBe("Live prose.\n");
    expect(frontmatter(exportedLines.slice(0, upstreamEnd + 1).join("\n") + "\n").draftmesh_source_frontmatter).toBe(live.draftmesh_source_frontmatter);
    expect(frontmatter(result.value.files["memory/alpha/proposed/2026-10-04-draft.md"] as string)).toMatchObject({ status: "draft" });
    expect(frontmatter(result.value.files["memory/archive/alpha/2026-10-03-retired.md"] as string)).toMatchObject({ status: "deprecated", tags: ["alpha"] });
    expect(frontmatter(result.value.files["memory/archive/2026-10-02-legacy.md"] as string)).toMatchObject({ status: "deprecated" });
    expect(frontmatter(result.value.files["memory/alpha/README.md"] as string)).not.toHaveProperty("verified");
    expect(result.value.files).not.toHaveProperty("memory/archive/alpha/not-an-entry.md");
    expect(result.value.files["index.md"]).toContain('okf_version: "0.2"');
    expect(result.value.files["index.md"]).toContain("They record review, not a guarantee");
    expect(result.value.files).toHaveProperty("memory/alpha/proposed/index.md");
    expect(result.value.files).toHaveProperty("memory/archive/alpha/index.md");
    expect(isMemoryOkfExport(result.value)).toBe(true);
  });

  it("keeps malformed frontmatter literal, never infers sibling trust, and degrades a failed provider", async () => {
    const contents = {
      "memory/a/2026-10-04-one.md": "---\ntitle: Unclosed\nverified: forged\nBody\n",
      "memory/a/2026-10-04-two.md": "---\r\ntitle: Second\r\ngenerated: forged\r\nverified: forged\r\nunknown: value\r\n---\r\nSecond body.\r\n",
    };
    const provedOne = await buildMemoryOkfExport(store(contents), {
      mode: "hosted",
      evidence: async () => ({
        complete: true,
        documents: {
          "memory/a/2026-10-04-one.md": { verified: [{ by: "human:u1", at: "2026-10-04T10:00:00.000Z" }] },
        },
      }),
    });
    expect(provedOne.ok).toBe(true);
    if (!provedOne.ok) return;
    expect(frontmatter(provedOne.value.files["memory/a/2026-10-04-one.md"] as string)).toHaveProperty("verified");
    expect(provedOne.value.files["memory/a/2026-10-04-one.md"]).toContain("---\ntitle: Unclosed\nverified: forged\nBody\n");
    const sibling = frontmatter(provedOne.value.files["memory/a/2026-10-04-two.md"] as string);
    expect(sibling).not.toHaveProperty("verified");
    expect(sibling).not.toHaveProperty("generated");
    expect(sibling.draftmesh_source_frontmatter).toBe(
      "---\r\ntitle: Second\r\ngenerated: forged\r\nverified: forged\r\nunknown: value\r\n---\r\n"
    );
    expect(provedOne.value.files["memory/a/2026-10-04-two.md"]?.endsWith("Second body.\r\n")).toBe(true);

    const unavailable = await buildMemoryOkfExport(store(contents), {
      mode: "hosted",
      evidence: async () => { throw new Error("audit unavailable"); },
    });
    expect(unavailable).toMatchObject({ ok: true, value: { provenance: { complete: false } } });
  });

  it("rejects duplicate sources, repeated cursors, read failures, and unknown or malformed evidence facts", async () => {
    const listFailure = await buildMemoryOkfExport({
      list: async () => ({ ok: false, error: { code: "forbidden" } }),
      read: vi.fn(),
    }, { mode: "local" });
    expect(listFailure).toEqual({ ok: false, error: { code: "forbidden" } });

    const duplicate = await buildMemoryOkfExport({
      list: async () => ({ ok: true, value: { docs: [{ path: "MEMORY.md" }, { path: "MEMORY.md" }], nextCursor: null } }),
      read: vi.fn(),
    }, { mode: "local" });
    expect(duplicate).toMatchObject({ ok: false, error: { code: "bad_request", detail: expect.stringContaining("duplicate") } });

    const repeated = await buildMemoryOkfExport({
      list: async () => ({ ok: true, value: { docs: [], nextCursor: "again" } }),
      read: vi.fn(),
    }, { mode: "local" });
    expect(repeated).toMatchObject({ ok: false, error: { code: "bad_request", detail: expect.stringContaining("repeated") } });

    const readFailure = await buildMemoryOkfExport({
      list: async () => ({ ok: true, value: { docs: [{ path: "MEMORY.md" }], nextCursor: null } }),
      read: async () => ({ ok: false, error: { code: "not_found" } }),
    }, { mode: "local" });
    expect(readFailure).toEqual({ ok: false, error: { code: "not_found" } });

    const invalidEvidence = await buildMemoryOkfExport(store({ "MEMORY.md": "Guide\n" }), {
      mode: "hosted",
      evidence: async () => ({
        complete: true,
        documents: { "memory/a/2026-10-04-unknown.md": { generated: { by: "human:u", at: "2026-10-04T10:00:00.000Z" } } },
      }),
    });
    expect(invalidEvidence).toMatchObject({ ok: false, error: { code: "server_error", detail: expect.stringContaining("invalid facts") } });
  });

  it("enforces listing, source, generated-file, content, and serialized-envelope bounds", async () => {
    const noRead = vi.fn();
    const tooManyListed = await buildMemoryOkfExport({
      list: async () => ({ ok: true, value: { docs: Array.from({ length: 10_001 }, (_, i) => ({ path: `notes/${i}.md` })), nextCursor: null } }),
      read: noRead,
    }, { mode: "local" });
    expect(tooManyListed).toMatchObject({ ok: false, error: { detail: expect.stringContaining("10000") } });

    const sourcePaths = Array.from({ length: 501 }, (_, i) => `memory/t/2026-10-04-entry-${i}.md`);
    const tooManySources = await buildMemoryOkfExport({
      list: async () => ({ ok: true, value: { docs: sourcePaths.map((path) => ({ path })), nextCursor: null } }),
      read: noRead,
    }, { mode: "local" });
    expect(tooManySources).toMatchObject({ ok: false, error: { detail: expect.stringContaining("500") } });
    expect(noRead).not.toHaveBeenCalled();

    const manyTopics = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [
      `memory/t${i}/proposed/2026-10-04-entry.md`, "x",
    ]));
    const tooManyFiles = await buildMemoryOkfExport(store(manyTopics), { mode: "local" });
    expect(tooManyFiles).toMatchObject({ ok: false, error: { detail: expect.stringContaining("1000 files") } });

    const tooManyContentBytes = await buildMemoryOkfExport(store({ "MEMORY.md": "x".repeat(MEMORY_OKF_BYTE_LIMIT + 1) }), { mode: "local" });
    expect(tooManyContentBytes).toMatchObject({ ok: false, error: { detail: expect.stringContaining("captured sources") } });

    const envelopeTooLarge = await buildMemoryOkfExport(store({ "MEMORY.md": "\"".repeat(Math.floor(MEMORY_OKF_BYTE_LIMIT / 2)) }), { mode: "local" });
    expect(envelopeTooLarge).toMatchObject({ ok: false, error: { detail: expect.stringContaining("serialized envelope") } });

    const oversizedFrontmatter = await buildMemoryOkfExport(store({
      "MEMORY.md": `---\nunknown: ${"x".repeat(MEMORY_OKF_FRONTMATTER_BYTE_LIMIT)}\n---\nBody\n`,
    }), { mode: "local" });
    expect(oversizedFrontmatter).toMatchObject({ ok: false, error: { detail: expect.stringContaining("frontmatter") } });
  });

  it("produces deterministic empty output and the wire validator rejects unsafe, colliding, oversized, and extra shapes", async () => {
    const first = await buildMemoryOkfExport(store({}), { mode: "local" });
    const second = await buildMemoryOkfExport(store({}), { mode: "local" });
    expect(first).toEqual(second);
    expect(first).toMatchObject({
      ok: true,
      value: { format: "okf", okfVersion: "0.2", provenance: { mode: "local", complete: false } },
    });
    if (!first.ok) return;
    expect(Object.keys(first.value.files)).toEqual(["index.md", "memory/index.md"]);

    expect(isMemoryOkfExport({ ...first.value, extra: true })).toBe(false);
    expect(isMemoryOkfExport({ ...first.value, provenance: { mode: "local", complete: true } })).toBe(false);
    expect(isMemoryOkfExport({ ...first.value, files: { "index.md": "x", "../escape.md": "x" } })).toBe(false);
    expect(isMemoryOkfExport({ ...first.value, files: { "index.md": "x", "INDEX.md": "x" } })).toBe(false);
    expect(isMemoryOkfExport({ ...first.value, files: { "index.md": "x", "a.md": "x", "a.md/child": "x" } })).toBe(false);
    expect(isMemoryOkfExport({ ...first.value, files: { "index.md": "x", "folder/.hidden": "x" } })).toBe(false);
    expect(isMemoryOkfExport({ ...first.value, files: { "index.md": "x", "C:drive.md": "x" } })).toBe(false);
    expect(isMemoryOkfExport({ ...first.value, files: { "index.md": "x", "__proto__/x.md": "x" } })).toBe(false);
    expect(isMemoryOkfExport({ ...first.value, files: { "index.md": "x", "caf\u00e9.md": "x", "cafe\u0301.md": "x" } })).toBe(false);
    expect(isMemoryOkfExport({ ...first.value, files: { "index.md": "x".repeat(MEMORY_OKF_BYTE_LIMIT) } })).toBe(false);
  });
});
