import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

/** `readDoc` for a document the test knows exists. */
async function readText(path: string): Promise<string> {
  const text = await readDoc(path);
  if (text === null) throw new Error(`${path} is not on the sync tip`);
  return text;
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

/** Versions on the workspace's sync ref (at most 50, like the old git log depth). */
async function countCommits(): Promise<number> {
  const page = await host.backend(fixture.workspaceId).log({ limit: 50, ref: "main" });
  return page.entries.length;
}

/** Whether `path` exists on the sync tip. */
async function docExists(path: string): Promise<boolean> {
  return (await readDoc(path)) !== null;
}

describe("renameDocument integration (DOCIO-006)", () => {
  let base: string;

  beforeEach(async () => {
    resetMetrics();
    base = await startHost();
  });

  afterEach(async () => {
    await host.close();
  });

  it("happy path: moves file, updates confident referrers, one version captured", async () => {
    // Seed files
    const markerContent = `# Plan\n\nSome prose.\n\n<!-- @draftmesh {"id":"cmt1","type":"comment","payload":{"text":"hello"}} -->\n`;
    await seedAt("plan.md", markerContent);

    await seedAt("roadmap.md", "# Roadmap\n\n[plan](plan.md)\n");
    await seedAt("notes/q3.md", "# Q3\n\n[plan](../plan.md)\n");

    // Capture V0
    const v0cap = lastSeed;
    expect(v0cap).not.toBeNull();
    const v0 = v0cap!.versionId;

    const logCountBefore = await countCommits();

    // POST rename
    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/rename`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ from: "plan.md", to: "roadmap/plan.md", baseVersionId: v0 }),
      }
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      versionId: string;
      updated: string[];
      skipped: { path: string; reason: string }[];
    };

    // File moved
    expect(await docExists("plan.md")).toBe(false);
    expect(await docExists("roadmap/plan.md")).toBe(true);

    // Renamed file still has original marker bytes
    const movedContent = (await readText("roadmap/plan.md"));
    expect(movedContent).toBe(markerContent);

    // Referrers updated to new relative paths
    const roadmapContent = (await readText("roadmap.md"));
    expect(roadmapContent).toContain("[plan](roadmap/plan.md)");
    expect(roadmapContent).not.toContain("[plan](plan.md)");

    const q3Content = (await readText("notes/q3.md"));
    expect(q3Content).toContain("[plan](../roadmap/plan.md)");
    expect(q3Content).not.toContain("[plan](../plan.md)");

    // Response lists both referrers as updated
    expect(body.updated).toHaveLength(2);
    expect(body.updated).toContain("roadmap.md");
    expect(body.updated).toContain("notes/q3.md");

    // Exactly one new version
    const logCountAfter = await countCommits();
    expect(logCountAfter).toBe(logCountBefore + 1);
  });

  it("ambiguous/skip: confident link rewritten; bare-text, external-url, ambiguous-link each skipped", async () => {
    // Create a "decoy" file so the ambiguous link resolves to a different file
    await seedAt("sub/plan.md", "# Decoy\n");
    await seedAt("plan.md", "# Plan\nOriginal.\n");

    const referrerContent = [
      "# Referrer",
      "",
      "Confident: [plan](plan.md)",
      "",
      "Bare text: see plan.md for details",
      "",
      "External: [ext](https://example.com/plan.md)",
      "",
      "Ambiguous: [other](sub/plan.md)",
    ].join("\n") + "\n";
    await seedAt("referrer.md", referrerContent);

    const v0cap = lastSeed;
    expect(v0cap).not.toBeNull();
    const v0 = v0cap!.versionId;

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/rename`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ from: "plan.md", to: "renamed/plan.md", baseVersionId: v0 }),
      }
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      versionId: string;
      updated: string[];
      skipped: { path: string; reason: string }[];
    };

    // File moved
    expect(await docExists("plan.md")).toBe(false);
    expect(await docExists("renamed/plan.md")).toBe(true);

    // Referrer: confident link rewritten
    const afterContent = (await readText("referrer.md"));
    expect(afterContent).toContain("[plan](renamed/plan.md)");

    // Bare text NOT rewritten
    expect(afterContent).toContain("see plan.md for details");

    // External link NOT rewritten
    expect(afterContent).toContain("[ext](https://example.com/plan.md)");

    // Ambiguous link NOT rewritten (still points to sub/plan.md)
    expect(afterContent).toContain("[other](sub/plan.md)");

    // Updated lists referrer.md
    expect(body.updated).toContain("referrer.md");

    // Each skipped reason appears for referrer.md
    const skippedPaths = body.skipped.map((s) => s.path);
    const skippedReasons = body.skipped.map((s) => s.reason);
    expect(skippedPaths).toContain("referrer.md");
    expect(skippedReasons).toContain("bare-text");
    expect(skippedReasons).toContain("external-url");
    expect(skippedReasons).toContain("ambiguous-link");
  });

  it("stale base: 412 returned, nothing moved or edited, version count unchanged", async () => {
    await seedAt("plan.md", "# Plan\nV0.\n");
    const v0cap = lastSeed;
    expect(v0cap).not.toBeNull();
    const v0 = v0cap!.versionId;

    // Advance past v0
    await seedAt("plan.md", "# Plan\nV1.\n");
    const v1cap = lastSeed;
    expect(v1cap).not.toBeNull();

    const logCountBefore = await countCommits();

    // Rename with stale base
    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/rename`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ from: "plan.md", to: "moved/plan.md", baseVersionId: v0 }),
      }
    );

    expect(res.status).toBe(412);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("precondition_failed");

    // Nothing moved
    expect(await docExists("plan.md")).toBe(true);
    expect(await docExists("moved/plan.md")).toBe(false);

    // Version count unchanged
    const logCountAfter = await countCommits();
    expect(logCountAfter).toBe(logCountBefore);
  });

  it("destination collision: 400 returned, nothing moved", async () => {
    await seedAt("plan.md", "# Plan\n");
    await seedAt("archive/plan.md", "# Archive plan\n");
    const v0cap = lastSeed;
    expect(v0cap).not.toBeNull();
    const v0 = v0cap!.versionId;

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/rename`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ from: "plan.md", to: "archive/plan.md", baseVersionId: v0 }),
      }
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("bad_request");

    // Nothing changed
    expect(await docExists("plan.md")).toBe(true);
    const archiveContent = (await readText("archive/plan.md"));
    expect(archiveContent).toBe("# Archive plan\n");
  });

  it("no-op referrers: unreferenced doc moved, one version, updated empty", async () => {
    await seedAt("plan.md", "# Plan\n");
    await seedAt("other.md", "# Other\nNo links here.\n");
    const v0cap = lastSeed;
    expect(v0cap).not.toBeNull();
    const v0 = v0cap!.versionId;

    const logCountBefore = await countCommits();

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/rename`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ from: "plan.md", to: "moved/plan.md", baseVersionId: v0 }),
      }
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      versionId: string;
      updated: string[];
      skipped: { path: string; reason: string }[];
    };

    expect(await docExists("plan.md")).toBe(false);
    expect(await docExists("moved/plan.md")).toBe(true);

    // other.md is unchanged
    const otherContent = (await readText("other.md"));
    expect(otherContent).toBe("# Other\nNo links here.\n");

    expect(body.updated).toHaveLength(0);

    // Exactly one new version
    const logCountAfter = await countCommits();
    expect(logCountAfter).toBe(logCountBefore + 1);
  });

  it("edge: from does not exist → 404", async () => {
    await seedAt("something.md", "# Something\n");
    const v0cap = lastSeed;
    expect(v0cap).not.toBeNull();
    const v0 = v0cap!.versionId;

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/rename`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ from: "nonexistent.md", to: "moved.md", baseVersionId: v0 }),
      }
    );

    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("not_found");
  });

  it("edge: to === from → 200 no-op, git log unchanged", async () => {
    await seedAt("plan.md", "# Plan\n");
    const v0cap = lastSeed;
    expect(v0cap).not.toBeNull();
    const v0 = v0cap!.versionId;

    const logCountBefore = await countCommits();

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/rename`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ from: "plan.md", to: "plan.md", baseVersionId: v0 }),
      }
    );

    expect(res.status).toBe(200);

    // No new version
    const logCountAfter = await countCommits();
    expect(logCountAfter).toBe(logCountBefore);
  });

  it("edge: traversal in from → 404 (an escape attempt learns nothing)", async () => {
    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/rename`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ from: "../escape.md", to: "target.md", baseVersionId: "any" }),
      }
    );

    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("not_found");
  });

  it("edge: cross-format rename (.md → .html) → 400, nothing moved", async () => {
    // Both extensions are documents the daemon serves, so only a same-format
    // guard stops this. Admitting it would leave Markdown bytes in a file every
    // surface renders, edits and splices markers into as HTML.
    await seedAt("plan.md", "# Plan\n");

    const res = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/rename`, {
      method: "POST",
      headers: authedHeaders(fixture.ownerToken),
      body: JSON.stringify({ from: "plan.md", to: "plan.html", baseVersionId: "any" }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("bad_request");
    // Rejected before any I/O — the source is untouched and no destination
    // was created (this must NOT be a precondition_failed on the bogus base).
    expect(await docExists("plan.md")).toBe(true);
    expect(await docExists("plan.html")).toBe(false);
  });

  it("edge: traversal in to → 404 (an escape attempt learns nothing)", async () => {
    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/rename`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ from: "plan.md", to: "../escape.md", baseVersionId: "any" }),
      }
    );

    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("not_found");
  });

  it("edge: .git segment in to → 404 (git-dir injection, resolves inside root)", async () => {
    await seedAt("plan.md", "# Plan\n");
    const v0cap = lastSeed;
    expect(v0cap).not.toBeNull();
    const v0 = v0cap!.versionId;

    const res = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/rename`, {
      method: "POST",
      headers: authedHeaders(fixture.ownerToken),
      body: JSON.stringify({ from: "plan.md", to: ".git/hooks/x.md", baseVersionId: v0 }),
    });

    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("not_found");
    // Confinement alone would have accepted this — .git/hooks/x.md resolves
    // INSIDE the workspace root — so nothing must have moved.
    expect(await docExists("plan.md")).toBe(true);
  });

  it("edge: destination extension the store will never list (.txt) → 400", async () => {
    await seedAt("plan.md", "# Plan\n");
    const v0cap = lastSeed;
    expect(v0cap).not.toBeNull();
    const v0 = v0cap!.versionId;

    const res = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/rename`, {
      method: "POST",
      headers: authedHeaders(fixture.ownerToken),
      body: JSON.stringify({ from: "plan.md", to: "notes.txt", baseVersionId: v0 }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("bad_request");
    // A rename the Files pane will never list again is effectively a delete.
    expect(await docExists("plan.md")).toBe(true);
    expect(await docExists("notes.txt")).toBe(false);
  });
});
