/**
 * Questions route, host integration (issue #250, spec D4):
 * GET /v1/workspaces/{ws}/docs/{docPath}/questions
 *
 * The hosted test host (`composeHost` over a BackendDocStore) — so what runs
 * here is the route on the REAL hosted composition, not a stub.
 * `apps/daemon/test/docs/questions-route.test.ts` covers the detector-wiring
 * and format branches; this file covers the pieces that need the real
 * composition: store-backed versionIds, the track→re-read round trip, and
 * that an unauthenticated caller is refused exactly as the neighbouring
 * markers query refuses one.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reset as resetMetrics } from "@draftmesh/platform/obs/metrics";
import type { DocQuestions } from "@draftmesh/engine/docs/question-detect";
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

/** Acceptance #5's fixture shape — see the Docker-free route test for the rule-by-rule notes. */
const FIXTURE = [
  "# Retention policy",
  "",
  "The service keeps every version of a document for the life of the workspace.",
  "Is that what we want? It is what we ship today, and nobody has complained.",
  "",
  "## Open questions",
  "",
  "- How long should a deleted workspace's versions survive?",
  "- Who pays for cold storage after the first year?",
  "",
  "## Rollout",
  "",
  "- Should the migration run before or after the pricing change?",
  "",
  "```sh",
  "# Is this a question?",
  "dm migrate --dry-run",
  "```",
  "",
  "## FAQ",
  "",
  "- Does retention cost money?",
  "",
].join("\n");

describe("GET /v1/workspaces/{ws}/docs/{path}/questions (host integration)", () => {
  let base: string;

  beforeEach(async () => {
    resetMetrics();
    base = await startHost();
  });

  afterEach(async () => {
    await host.close();
  });

  function marker(json: Record<string, unknown>): string {
    return `<!-- @draftmesh${JSON.stringify(json)} -->`;
  }

  function questionsUrl(docPath: string): string {
    return `${base}/v1/workspaces/${fixture.workspaceId}/docs/${docPath}/questions`;
  }

  async function seedFiles(files: Record<string, string>): Promise<void> {
    for (const [rel, content] of Object.entries(files)) {
      await seedAt(rel, content);
    }
  }

  async function getQuestions(docPath: string): Promise<DocQuestions> {
    const res = await fetch(questionsUrl(docPath), { headers: authedHeaders(fixture.ownerToken) });
    expect(res.status).toBe(200);
    return (await res.json()) as DocQuestions;
  }

  it("returns the D4 shape with candidates in document order and zero counts", async () => {
    await seedFiles({ "retention.md": FIXTURE });

    const body = await getQuestions("retention.md");
    expect(body.open).toBe(0);
    expect(body.resolved).toBe(0);
    expect(body.truncated).toBe(false);
    expect(typeof body.versionId).toBe("string");
    expect(body.versionId).not.toBe("");
    expect(body.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(body.candidates.map((c) => c.quote)).toEqual([
      "How long should a deleted workspace's versions survive?",
      "Who pays for cold storage after the first year?",
      "Should the migration run before or after the pricing change?",
    ]);
    for (const c of body.candidates) {
      expect(FIXTURE.slice(c.spliceByteOffset - c.quote.length, c.spliceByteOffset)).toBe(c.quote);
    }
  });

  it("a tracked question is counted, not offered again", async () => {
    await seedFiles({
      "retention.md":
        FIXTURE +
        marker({
          type: "question",
          id: "q-tracked",
          author: "Maya",
          status: "open",
          anchor: "How long should a deleted workspace's versions survive?",
          payload: {
            prompt: "How long should a deleted workspace's versions survive?",
            kind: "heuristic",
          },
        }) +
        "\n",
    });

    const body = await getQuestions("retention.md");
    expect(body.open).toBe(1);
    expect(body.resolved).toBe(0);
    expect(body.candidates.map((c) => c.quote)).toEqual([
      "Who pays for cold storage after the first year?",
      "Should the migration run before or after the pricing change?",
    ]);
  });

  it("POST markers with a candidate's own anchor removes it and increments open", async () => {
    await seedFiles({ "retention.md": FIXTURE });

    const before = await getQuestions("retention.md");
    const target = before.candidates[0];
    expect(target).toBeDefined();
    if (target === undefined) return;

    const post = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/docs/retention.md/markers`, {
      method: "POST",
      headers: { ...authedHeaders(fixture.ownerToken), "content-type": "application/json" },
      body: JSON.stringify({
        baseVersionId: before.versionId,
        type: "question",
        anchor: { quote: target.quote, spliceByteOffset: target.spliceByteOffset },
        payload: { prompt: target.text, kind: "heuristic" },
      }),
    });
    expect(post.status).toBe(200);

    const after = await getQuestions("retention.md");
    expect(after.open).toBe(1);
    expect(after.candidates.map((c) => c.quote)).not.toContain(target.quote);
    expect(after.candidates).toHaveLength(before.candidates.length - 1);
  });

  it("a .json document answers zeros (markerless format, not an error)", async () => {
    await seedFiles({ "data.json": JSON.stringify({ q: "Who decides this?" }, null, 2) + "\n" });

    const body = await getQuestions("data.json");
    expect(body.open).toBe(0);
    expect(body.resolved).toBe(0);
    expect(body.candidates).toEqual([]);
    expect(body.truncated).toBe(false);
    expect(body.versionId).not.toBe("");
  });

  it("404s for a missing document", async () => {
    await seedFiles({ "retention.md": FIXTURE });
    const res = await fetch(questionsUrl("nope.md"), { headers: authedHeaders(fixture.ownerToken) });
    expect(res.status).toBe(404);
  });

  it("refuses an unauthenticated caller with the same status the markers query gives", async () => {
    await seedFiles({ "retention.md": FIXTURE });

    const questions = await fetch(questionsUrl("retention.md"));
    const markers = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/markers`);
    expect(questions.status).toBe(markers.status);
    expect(questions.status).not.toBe(200);

    const badToken = { authorization: "Bearer not-a-real-token" };
    const questionsBad = await fetch(questionsUrl("retention.md"), { headers: badToken });
    const markersBad = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/markers`, {
      headers: badToken,
    });
    expect(questionsBad.status).toBe(markersBad.status);
    expect(questionsBad.status).not.toBe(200);
  });

  it("405s for a non-GET method", async () => {
    await seedFiles({ "retention.md": FIXTURE });
    const res = await fetch(questionsUrl("retention.md"), {
      method: "POST",
      headers: authedHeaders(fixture.ownerToken),
    });
    expect(res.status).toBe(405);
  });
});
