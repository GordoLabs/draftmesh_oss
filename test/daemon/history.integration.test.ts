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

/** Remove `path` in one commit on the sync ref, as a device push of a delete would. */
async function deleteAt(path: string): Promise<{ versionId: string }> {
  const versionId = await host.backend(fixture.workspaceId).commit({
    ref: "main",
    files: {},
    deletePaths: [path],
    message: `delete ${path}`,
    author: { name: "Sync Seeder", email: "seed@example.com" },
  });
  lastSeed = { versionId };
  return lastSeed;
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

// Vocabulary rule (daemon-local-api §4): no git terminology and no hash-shaped
// token in any HUMAN field of the page. `versionId` / `nextCursor` are the
// engine's opaque tokens and are excluded from the hash scan — same exemption
// the engine's own history-label tests use.
const GIT_TERM_RE = /\b(git|commit|sha|oid|branch|merge|head)\b/i;
const HASH_RE = /\b[0-9a-f]{7,40}\b/i;

interface HistoryItem {
  versionId: string;
  createdAt: string;
  when: string;
  whatChanged: string;
  principal: string;
  attribution?: string;
}

interface HistoryPage {
  items: HistoryItem[];
  hasMore: boolean;
  nextCursor: string | null;
}

describe("GET /v1/workspaces/{ws}/docs/{path}/history (paged version history)", () => {
  let base: string;

  beforeEach(async () => {
    resetMetrics();
    base = await startHost();
  });

  afterEach(async () => {
    await host.close();
  });

  /** Seed one captured version per content; returns versionIds oldest-first. */
  async function seedVersions(contents: string[]): Promise<string[]> {
    const ids: string[] = [];
    for (const content of contents) {
      await seedAt("plan.md", content);
      const cap = lastSeed;
      expect(cap).not.toBeNull();
      ids.push(cap!.versionId);
    }
    return ids;
  }

  function historyUrl(path: string, params: Record<string, string>): string {
    const qs = new URLSearchParams(params).toString();
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    return `${base}/v1/workspaces/${fixture.workspaceId}/docs/${encoded}/history${qs ? `?${qs}` : ""}`;
  }

  it("happy path (offline, no account): pageSize-capped, newest-first, opaque versionIds, human-only fields, nextCursor present", async () => {
    const ids = await seedVersions(["v1\n", "v2\n", "v3\n", "v4\n", "v5\n"]);

    const res = await fetch(historyUrl("plan.md", { pageSize: "3" }), {
      headers: authedHeaders(fixture.ownerToken),
    });

    expect(res.status).toBe(200);
    const page = (await res.json()) as HistoryPage;

    // Exactly N entries, newest-first (mirror of the capture order)
    expect(page.items.length).toBe(3);
    expect(page.items.map((i) => i.versionId)).toEqual([ids[4], ids[3], ids[2]]);

    for (const item of page.items) {
      // Non-empty opaque versionId + human when/what-changed fields
      expect(typeof item.versionId).toBe("string");
      expect(item.versionId.length).toBeGreaterThan(0);
      expect(item.when.length).toBeGreaterThan(0);
      expect(Number.isFinite(Date.parse(item.createdAt))).toBe(true);
      expect(item.whatChanged.length).toBeGreaterThan(0);
      expect(item.principal.length).toBeGreaterThan(0);

      // Per-row assurance (issue #207). seedVersions lands each version as a
      // device push would, under the pushing author's own name — a claim the
      // store records but cannot verify, so every row reads "self-asserted".
      // (The "disk" arm was the deleted local capture's: bytes no author
      // claimed.)
      expect(item.attribution).toBe("self-asserted");

      // Only display fields, attribution, the portable timestamp and the
      // per-document text flag and number (#740 D2/D10) are exposed.
      expect(Object.keys(item).sort()).toEqual(
        ["attribution", "createdAt", "principal", "textChange", "versionId", "versionOrdinal", "whatChanged", "when"].sort()
      );

      // No git term or hash pattern in any human field
      expect(item.when).not.toMatch(GIT_TERM_RE);
      expect(item.when).not.toMatch(HASH_RE);
      expect(item.whatChanged).not.toMatch(GIT_TERM_RE);
      expect(item.whatChanged).not.toMatch(HASH_RE);
      expect(item.principal).not.toMatch(GIT_TERM_RE);
      expect(item.principal).not.toMatch(HASH_RE);
    }

    // No git term anywhere in the page's field names or human content
    // (opaque tokens stripped before the hash scan)
    const humanOnly = JSON.stringify({
      ...page,
      nextCursor: page.nextCursor === null ? null : "<opaque>",
      items: page.items.map(({ versionId: _vid, ...rest }) => rest),
    });
    expect(humanOnly).not.toMatch(GIT_TERM_RE);
    expect(humanOnly).not.toMatch(HASH_RE);

    // Older versions remain → nextCursor present
    expect(page.hasMore).toBe(true);
    expect(typeof page.nextCursor).toBe("string");
    expect((page.nextCursor as string).length).toBeGreaterThan(0);
  });

  it("pagination: cursor walk covers the full history with no gaps/overlaps and the final page has no nextCursor", async () => {
    const ids = await seedVersions(["a\n", "b\n", "c\n", "d\n", "e\n", "f\n", "g\n"]);

    const collected: string[] = [];
    let cursor: string | null = null;
    let pages = 0;

    for (;;) {
      const params: Record<string, string> = { pageSize: "3" };
      if (cursor !== null) params["cursor"] = cursor;

      const res = await fetch(historyUrl("plan.md", params), {
        headers: authedHeaders(fixture.ownerToken),
      });
      expect(res.status).toBe(200);
      const page = (await res.json()) as HistoryPage;
      pages++;

      collected.push(...page.items.map((i) => i.versionId));

      if (page.nextCursor === null) {
        expect(page.hasMore).toBe(false);
        break;
      }
      cursor = page.nextCursor;
      expect(pages).toBeLessThan(10); // safety against a runaway walk
    }

    // 7 versions at pageSize 3 → 3 + 3 + 1
    expect(pages).toBe(3);

    // Concatenation equals the full version list newest-first: no dup, no gap, no reorder
    expect(collected).toEqual([...ids].reverse());
    expect(new Set(collected).size).toBe(collected.length);
  });

  it("invalid cursor yields a 400 bad_request envelope, never a 500", async () => {
    await seedVersions(["v1\n", "v2\n"]);

    const res = await fetch(
      historyUrl("plan.md", { pageSize: "2", cursor: "not-a-real-cursor" }),
      { headers: authedHeaders(fixture.ownerToken) }
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("bad_request");
    expect(typeof body["action"]).toBe("string");
    expect(typeof body["message"]).toBe("string");
    expect(typeof body["retryable"]).toBe("boolean");
  });

  it("empty edges: a single version → one entry, no nextCursor", async () => {
    // (The zero-version edge — bytes on disk that were never captured — was
    // the deleted local capture's; in the sync store every document is a
    // version.)
    await seedVersions(["only\n"]);
    const res1 = await fetch(historyUrl("plan.md", { pageSize: "5" }), {
      headers: authedHeaders(fixture.ownerToken),
    });
    expect(res1.status).toBe(200);
    const page1 = (await res1.json()) as HistoryPage;
    expect(page1.items.length).toBe(1);
    expect(page1.hasMore).toBe(false);
    expect(page1.nextCursor).toBeNull();
    expect(page1.items[0]!.whatChanged.length).toBeGreaterThan(0);
  });

  it("cross-boundary path collapses to 404 and never reads outside the root", async () => {
    await seedVersions(["v1\n"]);

    {
      const res = await fetch(
        `${base}/v1/workspaces/${fixture.workspaceId}/docs/${encodeURIComponent("../secret.md")}/history?pageSize=5`,
        { headers: authedHeaders(fixture.ownerToken) }
      );

      expect(res.status).toBe(404);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body["code"]).toBe("not_found");

    }
  });

  it("requires the bearer token: a request without one is 401 via the shared choke-point", async () => {
    await seedVersions(["v1\n"]);

    const res = await fetch(historyUrl("plan.md", { pageSize: "5" }));
    expect(res.status).toBe(401);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("unauthorized");
  });

  it("missing document (never written to disk) returns 404 not_found with a complete envelope", async () => {
    const res = await fetch(historyUrl("ghost.md", { pageSize: "5" }), {
      headers: authedHeaders(fixture.ownerToken),
    });

    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("not_found");
    expect(typeof body["action"]).toBe("string");
    expect(typeof body["message"]).toBe("string");
    expect(typeof body["retryable"]).toBe("boolean");
    // No items/versions field should leak
    expect(body["items"]).toBeUndefined();
    expect(body["versions"]).toBeUndefined();
  });

  it("deleted document history includes the deletion and prior content versions, with pagination surviving recreation", async () => {
    const [createdId, editedId] = await seedVersions(["v1\n", "v2\n"]);

    const deleted = await deleteAt("plan.md");
    expect(deleted).not.toBeNull();
    const deletedId = deleted!.versionId;

    // The path is absent at HEAD, but its history remains addressable. At a
    // one-item page size, the deletion itself is the first page and carries a
    // continuation into the last content-bearing versions.
    const deletedPage1Res = await fetch(historyUrl("plan.md", { pageSize: "1" }), {
      headers: authedHeaders(fixture.ownerToken),
    });
    expect(deletedPage1Res.status).toBe(200);
    const deletedPage1 = (await deletedPage1Res.json()) as HistoryPage;
    expect(deletedPage1.items.map((item) => item.versionId)).toEqual([deletedId]);
    expect(deletedPage1.items[0]!.whatChanged).toBe("Deleted plan.md");
    expect(deletedPage1.hasMore).toBe(true);
    expect(deletedPage1.nextCursor).not.toBeNull();

    const deletedPage2Res = await fetch(
      historyUrl("plan.md", { pageSize: "1", cursor: deletedPage1.nextCursor! }),
      { headers: authedHeaders(fixture.ownerToken) }
    );
    expect(deletedPage2Res.status).toBe(200);
    const deletedPage2 = (await deletedPage2Res.json()) as HistoryPage;
    expect(deletedPage2.items.map((item) => item.versionId)).toEqual([editedId]);

    const badCursorRes = await fetch(
      historyUrl("plan.md", { pageSize: "1", cursor: "not-a-real-cursor" }),
      { headers: authedHeaders(fixture.ownerToken) }
    );
    expect(badCursorRes.status).toBe(400);
    expect((await badCursorRes.json()) as Record<string, unknown>).toMatchObject({
      code: "bad_request",
    });

    // Recreating the path adds a new version without hiding either the deletion
    // or the original contents. Cursor-walking the filtered history remains
    // gap-free across both lifecycle boundaries.
    await seedAt("plan.md", "v3 recreated\n");
    const recreated = lastSeed;
    expect(recreated).not.toBeNull();
    const recreatedId = recreated!.versionId;

    const walked: HistoryItem[] = [];
    let cursor: string | null = null;
    for (;;) {
      const params: Record<string, string> = { pageSize: "2" };
      if (cursor !== null) params["cursor"] = cursor;
      const response = await fetch(historyUrl("plan.md", params), {
        headers: authedHeaders(fixture.ownerToken),
      });
      expect(response.status).toBe(200);
      const page = (await response.json()) as HistoryPage;
      walked.push(...page.items);
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }

    expect(walked.map((item) => item.versionId)).toEqual([
      recreatedId,
      deletedId,
      editedId,
      createdId,
    ]);
    expect(walked.map((item) => item.whatChanged)).toEqual([
      "Added plan.md",
      "Deleted plan.md",
      "Edited plan.md",
      "Saved version",
    ]);
  });

  it("per-document scoping: history is filtered to only versions that touched the requested path", async () => {
    // Helper: write one file and capture, returning the new versionId.
    // Each call only mutates the named file; the other file is already on disk
    // and unchanged, so its path does NOT appear in this commit's diff.
    async function captureFile(relPath: string, content: string): Promise<string> {
      await seedAt(relPath, content);
      const cap = lastSeed;
      expect(cap).not.toBeNull();
      return cap!.versionId;
    }

    // Use a third file to anchor the repo's first commit so neither a.md nor
    // b.md appears in it.  Then introduce a.md and b.md in separate commits
    // (each touching only that one file).  Interleaved single-file edits follow.
    await seedAt("notes.md", "seed\n"); // anchor commit — touches only notes.md

    const aIds: string[] = [];
    const bIds: string[] = [];

    // Introduce each file in its own commit — touches only the named file
    aIds.push(await captureFile("a.md", "a-v1\n"));
    bIds.push(await captureFile("b.md", "b-v1\n"));
    // Interleaved edits: a,b,b,a — each commit touches exactly one file
    aIds.push(await captureFile("a.md", "a-v2\n"));
    bIds.push(await captureFile("b.md", "b-v2\n"));
    bIds.push(await captureFile("b.md", "b-v3\n"));
    aIds.push(await captureFile("a.md", "a-v3\n"));

    // (i) a.md history returns only a-touching versions
    const resA = await fetch(historyUrl("a.md", { pageSize: "10" }), {
      headers: authedHeaders(fixture.ownerToken),
    });
    expect(resA.status).toBe(200);
    const pageA = (await resA.json()) as HistoryPage;
    expect(pageA.items.length).toBe(aIds.length);
    const aVersionIds = pageA.items.map((i) => i.versionId);
    for (const id of aIds) {
      expect(aVersionIds).toContain(id);
    }
    // No b-only version ids appear in a.md's history
    for (const id of bIds) {
      expect(aVersionIds).not.toContain(id);
    }

    // (ii) Cursor-walk a.md to exhaustion at pageSize=2
    const walkedA: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      const params: Record<string, string> = { pageSize: "2" };
      if (cursor !== null) params["cursor"] = cursor;
      const r = await fetch(historyUrl("a.md", params), {
        headers: authedHeaders(fixture.ownerToken),
      });
      expect(r.status).toBe(200);
      const pg = (await r.json()) as HistoryPage;
      pages++;
      walkedA.push(...pg.items.map((i) => i.versionId));
      if (pg.nextCursor === null) {
        expect(pg.hasMore).toBe(false);
        break;
      }
      cursor = pg.nextCursor;
      expect(pages).toBeLessThan(10);
    }
    // Concatenation equals the full a-only list newest-first; no dups/gaps
    expect(walkedA).toEqual([...aIds].reverse());
    expect(new Set(walkedA).size).toBe(walkedA.length);

    // (iii) b.md's history has disjoint versionIds from a.md's
    const resB = await fetch(historyUrl("b.md", { pageSize: "10" }), {
      headers: authedHeaders(fixture.ownerToken),
    });
    expect(resB.status).toBe(200);
    const pageB = (await resB.json()) as HistoryPage;
    const bVersionIds = new Set(pageB.items.map((i) => i.versionId));
    for (const id of aVersionIds) {
      expect(bVersionIds.has(id)).toBe(false);
    }

    // (iv) Orientation check: the version that first ADDED a.md must carry an
    // "Added" label — this pins diff argument order (parent→child, not child→parent).
    // "Edited"/"Saved version" assertions cannot catch a reversed diff.
    const addedItem = pageA.items.find((i) => i.versionId === aIds[0]!);
    expect(addedItem).toBeDefined();
    expect(addedItem!.whatChanged).toMatch(/Added/);
  });

  // #1656: an interior run of "/" is collapsed where docs.ts parses the
  // document path, so the history, the read and a version read all answer
  // the doubled spelling as the canonical one.
  it("redundant-separator path (double slash) returns the document's real history", async () => {
    // Seed notes/plan.md with two captured versions
    const subVersionIds: string[] = [];
    for (const content of ["sub-v1\n", "sub-v2\n"]) {
      await seedAt("notes/plan.md", content);
      const cap = lastSeed;
      expect(cap).not.toBeNull();
      subVersionIds.push(cap!.versionId);
    }

    // Canonical request — baseline to compare against
    const canonicalRes = await fetch(
      historyUrl("notes/plan.md", { pageSize: "10" }),
      { headers: authedHeaders(fixture.ownerToken) }
    );
    expect(canonicalRes.status).toBe(200);
    const canonicalPage = (await canonicalRes.json()) as HistoryPage;
    expect(canonicalPage.items.length).toBe(subVersionIds.length);

    // Redundant-separator request: built manually for explicitness; historyUrl
    // would also preserve the double slash since it encodes per segment.
    const doubleSlashUrl =
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/notes//plan.md/history?pageSize=10`;
    const doubleSlashRes = await fetch(doubleSlashUrl, {
      headers: authedHeaders(fixture.ownerToken),
    });

    expect(doubleSlashRes.status).toBe(200);
    const doubleSlashPage = (await doubleSlashRes.json()) as HistoryPage;

    // Must return the same items as the canonical path
    expect(doubleSlashPage.items.map((i) => i.versionId)).toEqual(
      canonicalPage.items.map((i) => i.versionId)
    );

    // The same spelling reads the document, and a version of it (#1656).
    const readRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/notes//plan.md`,
      { headers: authedHeaders(fixture.ownerToken) }
    );
    expect(readRes.status).toBe(200);
    expect(((await readRes.json()) as { content: string }).content).toBe("sub-v2\n");
    const versionRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/notes///plan.md?versionId=${encodeURIComponent(subVersionIds[0]!)}`,
      { headers: authedHeaders(fixture.ownerToken) }
    );
    expect(versionRes.status).toBe(200);
    expect(((await versionRes.json()) as { content: string }).content).toBe("sub-v1\n");
  });

  it("a leading or trailing doubled slash is not collapsed (#1656)", async () => {
    await seedAt("notes/plan.md", "edge\n");
    for (const tail of ["/notes/plan.md/history", "notes/plan.md/history//"]) {
      const res = await fetch(
        `${base}/v1/workspaces/${fixture.workspaceId}/docs/${tail}?pageSize=10`,
        { headers: authedHeaders(fixture.ownerToken) }
      );
      expect(res.status).not.toBe(200);
      await res.text();
    }
  });

  it("directory path returns 404 not_found", async () => {
    // Create a subdirectory (optionally with a file inside)
    await seedAt("docs-dir/readme.md", "inside\n");

    const res = await fetch(
      historyUrl("docs-dir", { pageSize: "5" }),
      { headers: authedHeaders(fixture.ownerToken) }
    );

    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("not_found");
    expect(typeof body["action"]).toBe("string");
    expect(typeof body["message"]).toBe("string");
    expect(typeof body["retryable"]).toBe("boolean");
  });
});
