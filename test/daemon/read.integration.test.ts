import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reset as resetMetrics } from "@draftmesh/platform/obs/metrics";
import { parseMarkers } from "@draftmesh/contracts";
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

describe("DOCIO-003 readDocument", () => {
  let base: string;

  beforeEach(async () => {
    resetMetrics();
    base = await startHost();
  });

  afterEach(async () => {
    await host.close();
  });

  it("happy path: returns content, two parsed markers, and a non-empty versionId", async () => {
    const marker1 = `<!-- @draftmesh{"type":"comment","id":"c1","author":"alice","status":"open","replies":[],"payload":{"text":"looks good"}} -->`;
    const marker2 = `<!-- @draftmesh{"type":"comment","id":"c2","author":"bob","status":"open","replies":[],"payload":{"text":"needs work"}} -->`;
    const fileContent = `# Plan\n\nSome prose here.\n\n${marker1}\n\nMore prose.\n\n${marker2}\n`;

    await seedAt("plan.md", fileContent);

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md`,
      { headers: authedHeaders(fixture.ownerToken) }
    );

    expect(res.status).toBe(200);

    const body = await res.json() as Record<string, unknown>;

    // content must equal on-disk bytes
    expect(body["content"]).toBe(fileContent);

    // markers must equal what parseMarkers returns
    const expected = parseMarkers(fileContent);
    expect(body["markers"]).toEqual(expected.annotations);
    expect((body["markers"] as unknown[]).length).toBe(2);

    // versionId must be a non-empty opaque string
    expect(typeof body["versionId"]).toBe("string");
    expect((body["versionId"] as string).length).toBeGreaterThan(0);
  });

  it("degraded marker: valid marker present, degradedCount 1, content byte-identical", async () => {
    const validMarker = `<!-- @draftmesh{"type":"comment","id":"v1","author":null,"status":"open","replies":[],"payload":{"text":"valid comment"}} -->`;
    const corruptMarker = `<!-- @draftmesh{"type":"comment","id":"bad", -->`;
    const fileContent = `# Doc\n\n${validMarker}\n\nProse.\n\n${corruptMarker}\n`;

    await seedAt("degraded.md", fileContent);

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/degraded.md`,
      { headers: authedHeaders(fixture.ownerToken) }
    );

    expect(res.status).toBe(200);

    const body = await res.json() as Record<string, unknown>;

    expect(body["content"]).toBe(fileContent);

    const markers = body["markers"] as unknown[];
    expect(markers.length).toBe(1);

    const first = markers[0] as Record<string, unknown>;
    expect(first["id"]).toBe("v1");

    expect(body["degradedCount"]).toBe(1);
  });

  it("reads Python and shell source byte-for-byte without interpreting marker-looking text", async () => {
    const python =
      "#!/usr/bin/env python3\r\nprint('café')\r\n" +
      '<!-- @draftmesh{"type":"comment","id":"literal"} -->\r\n';
    const shell = "#!/bin/sh\nprintf '%s\\n' '雪'\n";

    for (const [path, content] of [
      ["check.py", python],
      ["run.sh", shell],
    ] as const) {
      await seedAt(path, content);
    }

    for (const [path, content] of [
      ["check.py", python],
      ["run.sh", shell],
    ] as const) {
      const res = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/docs/${path}`, {
        headers: authedHeaders(fixture.ownerToken),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body["content"]).toBe(content);
      expect(body["markers"]).toEqual([]);
      expect(body["degradedCount"]).toBe(0);
      expect(body["duplicateIdCount"]).toBe(0);
    }
  });

  it("refuses invalid UTF-8 script bytes instead of returning replacement characters", async () => {
    const invalid = Buffer.from([
      0x23, 0x21, 0x2f, 0x62, 0x69, 0x6e, 0x2f, 0x73, 0x68, 0x0a, 0xff, 0x0a,
    ]);
    await seedAt("broken.sh", invalid);

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/broken.sh`,
      { headers: authedHeaders(fixture.ownerToken) }
    );

    // The hosted BackendDocStore refuses an undecodable text document as
    // not_found where the deleted fs store answered 400 unsupported_format
    // (#1407 Wave D follow-up). Either way a refusal, never a lossy decode.
    expect(res.status).toBe(404);
    const body = await res.json() as Record<string, unknown>;
    expect(body["code"]).toBe("not_found");
    expect(body["content"]).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("�");
  });

  it("refuses an invalid UTF-8 historical script version without corrupting its bytes", async () => {
    const invalid = Buffer.from([
      0x70, 0x72, 0x69, 0x6e, 0x74, 0x28, 0x27, 0xff, 0x27, 0x29, 0x0a,
    ]);
    await seedAt("check.py", invalid);
    const captured = lastSeed;
    expect(captured).not.toBeNull();

    // Make HEAD valid so this assertion can only be satisfied by the
    // historical-content path, not the current-content reader.
    await seedAt("check.py", "print('valid now')\n");

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/check.py?versionId=${captured!.versionId}`,
      { headers: authedHeaders(fixture.ownerToken) }
    );

    // A refusal (see above), never a lossy decode.
    expect(res.status).toBe(404);
    const body = await res.json() as Record<string, unknown>;
    expect(body["code"]).toBe("not_found");
    expect(body["content"]).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("�");
  });

  it("missing file: returns 404 with not_found envelope", async () => {
    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/gone.md`,
      { headers: authedHeaders(fixture.ownerToken) }
    );

    expect(res.status).toBe(404);

    const body = await res.json() as Record<string, unknown>;
    expect(body["code"]).toBe("not_found");
    expect(body["action"]).toBe("not_found");
    expect(body["message"]).toBe("Not found");
  });

  it("traversal refused: percent-encoded ../ path collapses to 404", async () => {
    // A document seeded beside the workspace's own root path must never be
    // reachable through an encoded `..` segment.
    {
      await seedAt("secret.md", "TOP SECRET");

      const res = await fetch(
        `${base}/v1/workspaces/${fixture.workspaceId}/docs/${encodeURIComponent("../secret.md")}`,
        { headers: authedHeaders(fixture.ownerToken) }
      );

      expect(res.status).toBe(404);

      const body = await res.json() as Record<string, unknown>;
      expect(body["code"]).toBe("not_found");
      expect(JSON.stringify(body)).not.toContain("TOP SECRET");
    }
  });
});
