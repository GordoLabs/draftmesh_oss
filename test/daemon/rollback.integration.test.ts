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

interface HistoryItem {
  versionId: string;
  when: string;
  whatChanged: string;
}

interface HistoryPage {
  items: HistoryItem[];
  hasMore: boolean;
  nextCursor: string | null;
}

describe("POST /v1/workspaces/{ws}/docs/{path}/rollback (rollback-as-new-version)", () => {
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

  function rollbackUrl(path: string): string {
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    return `${base}/v1/workspaces/${fixture.workspaceId}/docs/${encoded}/rollback`;
  }

  async function postRollback(path: string, body: unknown): Promise<Response> {
    return fetch(rollbackUrl(path), {
      method: "POST",
      headers: authedHeaders(fixture.ownerToken),
      body: JSON.stringify(body),
    });
  }

  async function fullHistory(): Promise<HistoryItem[]> {
    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/history?pageSize=100`,
      { headers: authedHeaders(fixture.ownerToken) }
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as HistoryPage).items;
  }

  it("restores an older version as one NEW current version: history grows by one, nothing removed", async () => {
    const ids = await seedVersions(["alpha\n", "bravo\n", "charlie\n"]);

    const res = await postRollback("plan.md", { versionId: ids[0] });
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      kind: string;
      version: { versionId: string; changedPaths: string[] };
    };

    // RestoreOutcome carries a NEW versionId (not any pre-existing one)
    expect(body.kind).toBe("restored");
    expect(typeof body.version.versionId).toBe("string");
    expect(body.version.versionId.length).toBeGreaterThan(0);
    expect(ids).not.toContain(body.version.versionId);

    // Working file holds the restored bytes
    expect((await readText("plan.md"))).toBe("alpha\n");

    // History grew by exactly one, new version on top, no version removed —
    // including the just-superseded one, still listable
    const items = await fullHistory();
    expect(items.length).toBe(ids.length + 1);
    expect(items[0]!.versionId).toBe(body.version.versionId);
    const listed = items.map((i) => i.versionId);
    for (const id of ids) {
      expect(listed).toContain(id);
    }

  });

  it("rolling back the same versionId twice: the second is a no-op — nothing captured", async () => {
    const ids = await seedVersions(["alpha\n", "bravo\n"]);

    const first = await postRollback("plan.md", { versionId: ids[0] });
    expect(first.status).toBe(200);
    expect(((await first.json()) as { kind: string }).kind).toBe("restored");

    const depthAfterFirst = (await fullHistory()).length;
    expect(depthAfterFirst).toBe(3);

    const second = await postRollback("plan.md", { versionId: ids[0] });
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as { kind: string };
    expect(secondBody.kind).toBe("noop");

    // Nothing captured
    expect((await fullHistory()).length).toBe(depthAfterFirst);
  });

  it("unknown versionId is refused with a not_found envelope and no state change", async () => {
    const ids = await seedVersions(["alpha\n", "bravo\n"]);

    const res = await postRollback("plan.md", {
      versionId: "0000000000000000000000000000000000000000",
    });

    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("not_found");

    // No new version captured, file unchanged
    expect((await fullHistory()).length).toBe(ids.length);
    expect((await readText("plan.md"))).toBe("bravo\n");
  });

  it("a cross-boundary path is refused (400 path_refused) and changes nothing", async () => {
    const ids = await seedVersions(["alpha\n", "bravo\n"]);

    {
      const res = await fetch(
        `${base}/v1/workspaces/${fixture.workspaceId}/docs/${encodeURIComponent("../secret.md")}/rollback`,
        {
          method: "POST",
          headers: authedHeaders(fixture.ownerToken),
          body: JSON.stringify({ versionId: ids[0] }),
        }
      );

      expect(res.status).toBe(400);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body["code"]).toBe("path_refused");

      // No state change inside the workspace
      expect((await fullHistory()).length).toBe(ids.length);
      expect(await readText("plan.md")).toBe("bravo\n");
    }
  });

  it("malformed body (missing/empty versionId) returns a 400 bad_request envelope with the four shared fields", async () => {
    const ids = await seedVersions(["alpha\n"]);

    for (const malformed of [{}, { versionId: "" }]) {
      const res = await postRollback("plan.md", malformed);
      expect(res.status).toBe(400);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body["code"]).toBe("bad_request");
      expect(typeof body["action"]).toBe("string");
      expect(typeof body["message"]).toBe("string");
      expect(typeof body["retryable"]).toBe("boolean");
    }

    // No state change from either malformed request
    expect((await fullHistory()).length).toBe(ids.length);
  });

  it("history and rollback both succeed on a workspace with only seeded versions", async () => {
    const ids = await seedVersions(["alpha\n", "bravo\n"]);

    const items = await fullHistory();
    expect(items.length).toBe(2);

    const res = await postRollback("plan.md", { versionId: ids[0] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { kind: string }).kind).toBe("restored");
    expect((await readText("plan.md"))).toBe("alpha\n");
  });

  it("concurrent rollback to the same versionId: one restores and one is a noop; history grows by exactly one", async () => {
    const ids = await seedVersions(["alpha\n", "bravo\n", "charlie\n"]);
    const targetId = ids[0]!; // oldest version
    const depthBefore = (await fullHistory()).length;

    // Fire both requests genuinely concurrently
    const [resA, resB] = await Promise.all([
      postRollback("plan.md", { versionId: targetId }),
      postRollback("plan.md", { versionId: targetId }),
    ]);

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);

    const bodyA = (await resA.json()) as { kind: string };
    const bodyB = (await resB.json()) as { kind: string };

    const kinds = [bodyA.kind, bodyB.kind].sort();
    // One restored, one noop (order-independent)
    expect(kinds).toEqual(["noop", "restored"]);

    // History grew by exactly one
    expect((await fullHistory()).length).toBe(depthBefore + 1);

  });

  it("malformed versionId (non-oid-shaped string) is deterministically not_found with no state change", async () => {
    const ids = await seedVersions(["alpha\n", "bravo\n"]);
    const depthBefore = ids.length;
    const contentBefore = (await readText("plan.md"));

    const res = await postRollback("plan.md", { versionId: "not-a-version-id" });

    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("not_found");

    // No state change
    expect((await fullHistory()).length).toBe(depthBefore);
    expect((await readText("plan.md"))).toBe(contentBefore);
  });

  it("requires the bearer token: a request without one is 401 and causes no state change", async () => {
    const ids = await seedVersions(["alpha\n", "bravo\n"]);
    const depthBefore = ids.length;

    const res = await fetch(rollbackUrl("plan.md"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ versionId: ids[0] }),
    });

    expect(res.status).toBe(401);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("unauthorized");

    // No state change
    expect((await fullHistory()).length).toBe(depthBefore);
  });
});
