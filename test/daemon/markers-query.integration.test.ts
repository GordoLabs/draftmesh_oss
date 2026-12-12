/**
 * Cross-doc markers query integration tests (threaded-replies spec 2026-07-04):
 * GET /v1/workspaces/{ws}/markers?assignedTo=&mentions=&status=&type=
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reset as resetMetrics } from "@draftmesh/platform/obs/metrics";
import type { Annotation } from "@draftmesh/contracts";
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

describe("GET /v1/workspaces/{ws}/markers (cross-doc query)", () => {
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

  async function seedDocs(): Promise<void> {
    await seedAt("a.md", [
      "Doc A.",
      marker({ type: "question", id: "c-q1", author: "A", status: "open",
        assignedTo: { name: "review-bot", principalId: "01HBOT", principalKind: "agent" },
        payload: { prompt: "Which?" } }),
      marker({ type: "comment", id: "c-c1", author: "A", status: "resolved",
        mentions: [{ name: "review-bot", principalId: "01HBOT" }],
        payload: { text: "done" } }),
    ].join("\n") + "\n");
    await seedAt("b.md", [
      "Doc B.",
      marker({ type: "comment", id: "c-c2", author: "B", status: "open",
        replies: [{ author: "C", text: "ping", mentions: [{ name: "review-bot", principalId: "01HBOT" }] }],
        payload: { text: "look" } }),
      marker({ type: "comment", id: "c-c3", author: "B", status: "open",
        assignedTo: { name: "Someone Else", principalId: "01HOTHER" },
        payload: { text: "not ours" } }),
    ].join("\n") + "\n");
  }

  it("filters by assignedTo principalId across docs", async () => {
    await seedDocs();
    const res = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/markers?assignedTo=01HBOT`, {
      headers: authedHeaders(fixture.ownerToken),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: { docPath: string; marker: Annotation }[] };
    expect(body.items.map((i) => i.marker.id)).toEqual(["c-q1"]);
    expect(body.items[0]!.docPath).toBe("a.md");
  });

  it("mentions filter matches envelope AND reply mentions", async () => {
    await seedDocs();
    const res = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/markers?mentions=01HBOT`, {
      headers: authedHeaders(fixture.ownerToken),
    });
    const body = (await res.json()) as { items: { docPath: string; marker: Annotation }[] };
    expect(body.items.map((i) => i.marker.id).sort()).toEqual(["c-c1", "c-c2"]);
  });

  it("combines status/type filters", async () => {
    await seedDocs();
    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/markers?mentions=01HBOT&status=open&type=comment`,
      { headers: authedHeaders(fixture.ownerToken) }
    );
    const body = (await res.json()) as { items: { docPath: string; marker: Annotation }[] };
    expect(body.items.map((i) => i.marker.id)).toEqual(["c-c2"]);
  });

  it("assignedTo=me resolves to the session principal (principalId-first, name fallback)", async () => {
    // The hosted test host's session principal is "stub" / "Stub User" (see
    // startHost above). Look it up via GET /v1/identity rather than
    // hardcoding, so this test still holds if the principal ever changes.
    const idRes = await fetch(`${base}/v1/identity`, { headers: authedHeaders(fixture.ownerToken) });
    expect(idRes.status).toBe(200);
    const me = (await idRes.json()) as { principalId: string; displayName: string };

    await seedAt("c.md", [
      "Doc C.",
      marker({ type: "comment", id: "c-me1", author: "X", status: "open",
        assignedTo: { name: me.displayName, principalId: me.principalId }, payload: { text: "by id" } }),
      marker({ type: "comment", id: "c-me2", author: "X", status: "open",
        assignedTo: { name: me.displayName.toUpperCase() }, payload: { text: "by name only" } }),
      marker({ type: "comment", id: "c-me3", author: "X", status: "open",
        assignedTo: { name: me.displayName, principalId: "01HDIFFERENT" }, payload: { text: "id mismatch wins over name" } }),
    ].join("\n") + "\n");

    const res = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/markers?assignedTo=me`, {
      headers: authedHeaders(fixture.ownerToken),
    });
    const body = (await res.json()) as { items: { docPath: string; marker: Annotation }[] };
    expect(body.items.map((i) => i.marker.id).sort()).toEqual(["c-me1", "c-me2"]);
  });

  it("returns empty items for no matches and 400 for bad params", async () => {
    await seedDocs();
    const empty = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/markers?assignedTo=01HNOBODY`, {
      headers: authedHeaders(fixture.ownerToken),
    });
    expect(empty.status).toBe(200);
    expect(((await empty.json()) as { items: unknown[] }).items).toEqual([]);

    const bad = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/markers?status=closed`, {
      headers: authedHeaders(fixture.ownerToken),
    });
    expect(bad.status).toBe(400);
  });

  it("returns 405 for non-GET methods", async () => {
    const res = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/markers`, {
      method: "POST",
      headers: authedHeaders(fixture.ownerToken),
    });
    expect(res.status).toBe(405);
  });
});
