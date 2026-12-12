import { afterEach, describe, expect, it } from "vitest";
import { reset as resetMetrics } from "@draftmesh/platform/obs/metrics";
import { startHostedTestHost, type HostedTestHost, type StartHostedTestHostOptions } from "./hosted-helpers.js";

// #1407 Wave D: this suite runs on the hosted test host (no Postgres, no
// folder, no git capture). Content is seeded as a device push would land it,
// and read back from the workspace's sync tip.
let host: HostedTestHost;
let fixture: { workspaceId: string; ownerToken: string };
let lastSeed: { versionId: string } | null = null;

/** Commit `content` at `path`, as a device push would land it. */
async function seedAt(path: string, content: string | Uint8Array): Promise<{ versionId: string }> {
  lastSeed = await host.seedDoc(fixture.workspaceId, path, content);
  return lastSeed;
}

/** The raw bytes at `path` on the sync tip (markers included); null when absent. */
async function readDoc(path: string): Promise<string | null> {
  return host.readDoc(fixture.workspaceId, path);
}

/** The host bearer and an accepted Origin; the harness injects the session principal. */
function authedHeaders(token: string): Record<string, string> {
  return {
    "content-type": "application/json",
    authorization: `Bearer ${token}`,
    origin: host.allowedOrigin,
  };
}

async function startHost(extra: StartHostedTestHostOptions = {}): Promise<string> {
  host = await startHostedTestHost({
    principal: { principalId: "stub", displayName: "Stub User", email: null },
    maxDocumentBytes: 1_000_000,
    ...extra,
  });
  fixture = { workspaceId: await host.createWorkspace("Test workspace"), ownerToken: host.token };
  lastSeed = null;
  return host.base;
}

interface TestContext {
  base: string;
  fixture: { workspaceId: string; ownerToken: string };
}

async function setupTest(): Promise<TestContext> {
  resetMetrics();
  const base = await startHost();
  return { base, fixture };
}

describe("listDocuments integration", () => {
  let ctx: TestContext;

  afterEach(async () => {
    await host.close();
  });

  it("happy path: lists .md files in nested subfolders, excludes non-markdown and *.tmp", async () => {
    ctx = await setupTest();
    const { base, fixture } = ctx;

    // Nested markdown documents
    await seedAt("root.md", "# root");
    await seedAt("sub/child.md", "# child");
    await seedAt("sub/nested/deep.md", "# deep");

    // Non-markdown file — should be excluded
    await seedAt("readme.txt", "not markdown");

    // (A dot-prefixed path such as `.git/**` never reaches the sync store at
    // all — #1074 keeps it off the wire — so there is nothing to seed.)

    // .tmp file — should be excluded
    await seedAt("notes.md.tmp", "tmp content");

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs`,
      { headers: authedHeaders(fixture.ownerToken) }
    );

    expect(res.status).toBe(200);
    const body = await res.json() as { docs: Array<{ path: string; byteSize: number; modifiedAt?: string; createdAt?: string }>; nextCursor: string | null };

    const paths = body.docs.map((d) => d.path);

    // Exactly the markdown files (workspace-relative, POSIX)
    expect(new Set(paths)).toEqual(new Set(["root.md", "sub/child.md", "sub/nested/deep.md"]));

    // No .git paths
    expect(paths.every((p) => !p.startsWith(".git"))).toBe(true);

    // No .tmp paths
    expect(paths.every((p) => !p.endsWith(".tmp"))).toBe(true);

    // No non-markdown paths
    expect(paths.every((p) => p.endsWith(".md") || p.endsWith(".markdown"))).toBe(true);

    // Each item has a byteSize; the timestamps are optional on the wire (the
    // sync store keeps no per-file mtime) and, when present, real ISO-8601.
    for (const doc of body.docs) {
      expect(typeof doc.byteSize).toBe("number");
      if (doc.modifiedAt !== undefined) expect(doc.modifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      // createdAt is conditional — filesystems that don't track a birthtime
      // omit it entirely. When present it must be a real ISO-8601 instant,
      // never the epoch-0 placeholder a faked birthtime would produce.
      if (doc.createdAt !== undefined) {
        expect(doc.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
        expect(Date.parse(doc.createdAt)).toBeGreaterThan(0);
      }
    }
  });

  it("lists .py and .sh scripts recursively, case-insensitively", async () => {
    ctx = await setupTest();
    const { base, fixture } = ctx;
    await seedAt("scripts/check.py", "print('ok')\n");
    await seedAt("scripts/RUN.SH", "#!/bin/sh\ntrue\n");
    await seedAt("scripts/nested/helper.PY", "pass\n");
    await seedAt("scripts/ignored.bash", "true\n");

    const res = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/docs`, {
      headers: authedHeaders(fixture.ownerToken),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { docs: Array<{ path: string }> };
    expect(body.docs.map((doc) => doc.path).sort()).toEqual([
      "scripts/RUN.SH",
      "scripts/check.py",
      "scripts/nested/helper.PY",
    ]);
  });

  it("pagination: 5 docs with pageSize=2 returns 3 pages, full union, no overlaps, last page nextCursor null", async () => {
    ctx = await setupTest();
    const { base, fixture } = ctx;

    // Create 5 .md files with sortable names
    for (let i = 1; i <= 5; i++) {
      await seedAt(`doc${i}.md`, `# doc ${i}`);
    }

    const allPaths: string[] = [];
    let cursor: string | null = null;
    let pageCount = 0;

    for (;;) {
      const url = new URL(`${base}/v1/workspaces/${fixture.workspaceId}/docs`);
      url.searchParams.set("pageSize", "2");
      if (cursor !== null) {
        url.searchParams.set("cursor", cursor);
      }

      const res = await fetch(url.toString(), {
        headers: authedHeaders(fixture.ownerToken),
      });
      expect(res.status).toBe(200);

      const body = await res.json() as { docs: Array<{ path: string }>; nextCursor: string | null };
      pageCount++;

      const pagePaths = body.docs.map((d) => d.path);

      // No overlaps with previously collected paths
      for (const p of pagePaths) {
        expect(allPaths).not.toContain(p);
        allPaths.push(p);
      }

      cursor = body.nextCursor;
      if (cursor === null) break;
    }

    // Exactly 3 pages
    expect(pageCount).toBe(3);

    // Union equals all 5 doc paths
    expect(new Set(allPaths)).toEqual(new Set(["doc1.md", "doc2.md", "doc3.md", "doc4.md", "doc5.md"]));
  });

  it("empty workspace: no .md files returns docs: [], nextCursor: null", async () => {
    ctx = await setupTest();
    const { base, fixture } = ctx;

    // Nothing seeded.

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs`,
      { headers: authedHeaders(fixture.ownerToken) }
    );

    expect(res.status).toBe(200);
    const body = await res.json() as { docs: unknown[]; nextCursor: unknown };

    expect(body.docs).toEqual([]);
    expect(body.nextCursor).toBeNull();
  });
});
