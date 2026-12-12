import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reset as resetMetrics } from "@draftmesh/platform/obs/metrics";
import { readFileAt } from "@draftmesh/engine/version/read-file";
import { parseMarkers, serializeMarker } from "@draftmesh/contracts";
import { contentHash } from "@draftmesh/engine/docs/content-hash";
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

/** The bytes of `path` at `versionId`, or null. */
async function readVersionFile(versionId: string, path: string): Promise<Buffer | null> {
  const content = await readFileAt(host.backend(fixture.workspaceId), versionId, path);
  if (content === null) return null;
  return typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
}

describe("writeDocument integration (DOCIO-004)", () => {
  let base: string;

  beforeEach(async () => {
    resetMetrics();
    base = await startHost();
  });

  afterEach(async () => {
    await host.close();
  });

  it("happy path: writes atomically and captures exactly one new version", async () => {
    // Create V0 baseline
    const seedContent = "# Plan\nInitial content.\n";
    await seedAt("plan.md", seedContent);
    const v0cap = lastSeed;
    expect(v0cap).not.toBeNull();
    const v0 = v0cap!.versionId;

    const logCountBefore = await countCommits();

    const newContent = "# Plan\nUpdated content.\n";
    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md`,
      {
        method: "PUT",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ content: newContent, baseVersionId: v0 }),
      }
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { versionId: string };
    expect(typeof body.versionId).toBe("string");
    expect(body.versionId).not.toBe(v0);
    const v1 = body.versionId;

    // Exactly one new version (no watcher double-capture)
    const logCountAfter = await countCommits();
    expect(logCountAfter).toBe(logCountBefore + 1);

    // Stored bytes equal what was written
    const storedBytes = await readVersionFile(v1,
      "plan.md"
    );
    expect(storedBytes).not.toBeNull();
    expect(storedBytes!.toString("utf8")).toBe(newContent);
  });

  it("stale base is refused — on-disk bytes are not clobbered", async () => {
    // Create V0 baseline
    const v0Content = "# Plan\nV0 content.\n";
    await seedAt("plan.md", v0Content);
    const v0cap = lastSeed;
    expect(v0cap).not.toBeNull();
    const v0 = v0cap!.versionId;

    // Advance disk to V1 out-of-band
    const v1Content = "# Plan\nV1 content — advanced out-of-band.\n";
    await seedAt("plan.md", v1Content);
    const v1cap = lastSeed;
    expect(v1cap).not.toBeNull();

    // PUT with stale V0 base
    const mayasContent = "# Plan\nMaya's edit — should be refused.\n";
    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md`,
      {
        method: "PUT",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ content: mayasContent, baseVersionId: v0 }),
      }
    );

    expect(res.status).toBe(412);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("precondition_failed");
    expect(body["action"]).toBe("repull_reapply");
    expect(typeof body["message"]).toBe("string");
    expect((body["message"] as string).length).toBeGreaterThan(0);

    // On-disk file still equals V1 bytes — Maya's bytes were NOT written
    const onDisk = (await readText("plan.md"));
    expect(onDisk).toBe(v1Content);
  });

  it("concurrent PUTs at V0: exactly one wins, the other gets 412, exactly one new version", async () => {
    // Create V0 baseline
    const v0Content = "# Plan\nV0 baseline.\n";
    await seedAt("plan.md", v0Content);
    const v0cap = lastSeed;
    expect(v0cap).not.toBeNull();
    const v0 = v0cap!.versionId;

    const logCountBefore = await countCommits();

    const [res1, res2] = await Promise.all([
      fetch(`${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md`, {
        method: "PUT",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ content: "# Plan\nTab 1 edit.\n", baseVersionId: v0 }),
      }),
      fetch(`${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md`, {
        method: "PUT",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ content: "# Plan\nTab 2 edit.\n", baseVersionId: v0 }),
      }),
    ]);

    const statuses = [res1.status, res2.status].sort();
    expect(statuses).toEqual([200, 412]);

    // Exactly one new version captured
    const logCountAfter = await countCommits();
    expect(logCountAfter).toBe(logCountBefore + 1);

    // The 200 response carries a new versionId
    const winner = res1.status === 200 ? res1 : res2;
    const winnerBody = (await winner.json()) as { versionId: string };
    expect(typeof winnerBody.versionId).toBe("string");
    expect(winnerBody.versionId).not.toBe(v0);
  });

  it("oversized content is refused — on-disk file unchanged", async () => {
    // Create V0 baseline
    const v0Content = "# Plan\nV0 content.\n";
    await seedAt("plan.md", v0Content);
    const v0cap = lastSeed;
    expect(v0cap).not.toBeNull();
    const v0 = v0cap!.versionId;

    // Re-start the host with a tiny maxDocumentBytes so normal content is
    // oversized, over the same seeded content.
    await host.close();
    base = await startHost({ maxDocumentBytes: 64 });
    await seedAt("plan.md", v0Content);
    const v0Small = lastSeed!.versionId;

    // Content that exceeds 64 bytes
    const bigContent = "# Plan\nThis content exceeds the 64-byte limit easily, yes it does.\n";
    expect(Buffer.byteLength(bigContent, "utf8")).toBeGreaterThan(64);

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md`,
      {
        method: "PUT",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ content: bigContent, baseVersionId: v0Small }),
      }
    );

    expect(res.status).toBe(413);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("payload_too_large");
    expect(body["action"]).toBe("too_large");
    expect(typeof body["message"]).toBe("string");
    expect((body["message"] as string).toLowerCase()).toContain("limit");

    // On-disk file is unchanged
    const onDisk = (await readText("plan.md"));
    expect(onDisk).toBe(v0Content);
  });

  it("create new file: PUT with empty baseVersionId creates the file and captures a version", async () => {
    const newContent = "# New Doc\nHello world.\n";
    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/new.md`,
      {
        method: "PUT",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ content: newContent, baseVersionId: "" }),
      }
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { versionId: string };
    expect(typeof body.versionId).toBe("string");
    expect(body.versionId.length).toBeGreaterThan(0);

    // File exists on disk with correct content
    const onDisk = (await readText("new.md"));
    expect(onDisk).toBe(newContent);

    // A version was captured
    const storedBytes = await readVersionFile(body.versionId,
      "new.md"
    );
    expect(storedBytes).not.toBeNull();
    expect(storedBytes!.toString("utf8")).toBe(newContent);
  });

  it("creates Python and shell source with exact UTF-8, CRLF, and trailing-newline bytes", async () => {
    const cases = [
      ["scripts/check.py", "#!/usr/bin/env python3\r\nprint('café')\r\n"],
      ["scripts/run.sh", "#!/bin/sh\nprintf '%s\\n' '雪'\n"],
    ] as const;

    for (const [path, content] of cases) {
      const res = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/docs/${path}`, {
        method: "PUT",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ content, baseVersionId: "" }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { versionId: string };
      expect(body.versionId.length).toBeGreaterThan(0);
      expect(await readText(path)).toBe(content);

      const stored = await readVersionFile(body.versionId,
        path
      );
      expect(stored?.equals(Buffer.from(content, "utf8"))).toBe(true);
    }
  });

  it("create at an unlistable extension: PUT .txt is refused 400 and nothing lands on disk", async () => {
    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/notes.txt`,
      {
        method: "PUT",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ content: "plain text\n", baseVersionId: "" }),
      }
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("bad_request");
    expect(body["action"]).toBe("fix_request");

    // The gate runs before any I/O — a document the Files pane would never
    // list is never created.
    expect(await readDoc("notes.txt")).toBeNull();
  });

  it("idempotent no-op: PUT same bytes returns 200 with current versionId and no new version", async () => {
    // Create V0 baseline
    const v0Content = "# Plan\nIdempotent content.\n";
    await seedAt("plan.md", v0Content);
    const v0cap = lastSeed;
    expect(v0cap).not.toBeNull();
    const v0 = v0cap!.versionId;

    const logCountBefore = await countCommits();

    // PUT identical bytes
    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md`,
      {
        method: "PUT",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ content: v0Content, baseVersionId: v0 }),
      }
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { versionId: string };
    // versionId equals the current head (no new version)
    expect(body.versionId).toBe(v0);

    // No new version was captured
    const logCountAfter = await countCommits();
    expect(logCountAfter).toBe(logCountBefore);
  });
  // Issue #1295 (spec table-editing-and-row-anchors D14): a whole-document
  // save that rewrites one cell of a row moves a comment anchored on that
  // whole row line to the new line on the same write. The route answers
  // `reanchoredMarkers` and does not also list the moved comment in
  // `orphanedMarkers` (computed from the body as sent, which still carries
  // the old quote); the next read stamps nothing orphaned.
  describe("row-line comment re-anchor (#1295)", () => {
    const HEADER = "| Feature | Value | Owner | Status |";
    const DELIM = "| --- | --- | --- | --- |";
    const ROW1 = "| Boss wall at port | 2.60 mm | | **TBD** |";
    const ROW2 = "| Boss wall at lid | 2.60 mm | | **TBD** |";
    const ROW1_EDITED = "| Boss wall at port | 2.68 mm | | **TBD** |";
    const ROW1_EDITED_AGAIN = "| Boss wall at port | 2.68 mm | Kenji | **TBD** |";

    function hold(anchor: string): string {
      const r = serializeMarker({
        type: "comment",
        id: "c-hold",
        author: "Grace",
        principalId: "01GRACE",
        principalKind: "user",
        status: "open",
        replies: [],
        payload: { text: "Compliance hold" },
        spliceByteOffset: 0,
        anchor,
      } as Annotation);
      if (!r.ok) throw new Error(r.error);
      return r.marker;
    }

    function doc(rows: readonly string[], markers: readonly string[]): string {
      return ["# Enclosure", "", ...rows, ...markers, "", "Tail.", ""].join("\n");
    }

    async function seed(): Promise<string> {
      await seedAt("enclosure.md", doc([HEADER, DELIM, ROW1, ROW2], [hold(ROW1)]));
      const cap = lastSeed;
      expect(cap).not.toBeNull();
      return cap!.versionId;
    }

    async function put(content: string, baseVersionId: string): Promise<Record<string, unknown>> {
      const res = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/docs/enclosure.md`, {
        method: "PUT",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ content, baseVersionId }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as Record<string, unknown>;
    }

    async function readMarker(): Promise<Annotation | undefined> {
      const res = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/docs/enclosure.md`, {
        headers: authedHeaders(fixture.ownerToken),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { markers: Annotation[] };
      return body.markers.find((m) => m.id === "c-hold");
    }

    it("a one-cell edit writes the moved envelope, answers reanchoredMarkers, and nothing is orphaned", async () => {
      const v0 = await seed();

      const saved = await put(doc([HEADER, DELIM, ROW1_EDITED, ROW2], [hold(ROW1)]), v0);

      expect(saved["reanchoredMarkers"]).toEqual([
        { markerId: "c-hold", type: "comment", from: ROW1, to: ROW1_EDITED },
      ]);
      expect(saved).not.toHaveProperty("orphanedMarkers");
      const onDisk = (await readText("enclosure.md"));
      expect(onDisk).toBe(doc([HEADER, DELIM, ROW1_EDITED, ROW2], [hold(ROW1_EDITED)]));
      // The committed version is the moved bytes, not the bytes as sent.
      const committed = await readVersionFile(saved["versionId"] as string,
        "enclosure.md"
      );
      expect(committed?.toString("utf8")).toBe(onDisk);
      const marker = await readMarker();
      expect(marker?.anchor).toBe(ROW1_EDITED);
      expect(marker?.orphaned).toBeUndefined();
      expect(marker?.author).toBe("Grace");
    });

    it("a client re-sending the older envelope with a further edit to that row converges", async () => {
      const v0 = await seed();
      const first = await put(doc([HEADER, DELIM, ROW1_EDITED, ROW2], [hold(ROW1)]), v0);

      // The editor still holds the envelope it loaded (anchored on ROW1).
      const second = await put(doc([HEADER, DELIM, ROW1_EDITED_AGAIN, ROW2], [hold(ROW1)]), first["versionId"] as string);

      expect(second["reanchoredMarkers"]).toEqual([
        { markerId: "c-hold", type: "comment", from: ROW1, to: ROW1_EDITED_AGAIN },
      ]);
      expect(second).not.toHaveProperty("orphanedMarkers");
      const onDisk = (await readText("enclosure.md"));
      expect(parseMarkers(onDisk).annotations[0]?.anchor).toBe(ROW1_EDITED_AGAIN);
      expect((await readMarker())?.orphaned).toBeUndefined();
    });

    it("a save that deletes the row still reports the comment orphaned, bytes as sent", async () => {
      const v0 = await seed();

      const sent = doc([HEADER, DELIM, ROW2], [hold(ROW1)]);
      const saved = await put(sent, v0);

      expect(saved).not.toHaveProperty("reanchoredMarkers");
      expect(saved["orphanedMarkers"]).toEqual([{ markerId: "c-hold", type: "comment", quote: ROW1 }]);
      expect((await readText("enclosure.md"))).toBe(sent);
      expect((await readMarker())?.orphaned).toBe(true);
    });
  });

  // Issue #741 (stale-signoff spec D12): a whole-document save that moves the
  // prose under a standing sign-off answers `outdated` with whose decision it
  // took out of date; a save that leaves the prose alone answers nothing.
  describe("outdated sign-offs on save (#741)", () => {
    const PROSE = "# ECO-114\n\nBoss wall at port: 2.60 mm.\n";
    const EDITED = "# ECO-114\n\nBoss wall at port: 2.50 mm.\n";

    function approval(pins: string): string {
      const r = serializeMarker({
        type: "approval",
        id: "a-grace",
        author: "Grace Okafor",
        principalId: "01GRACE",
        principalKind: "user",
        timestamp: "2026-10-25T10:00:00.000Z",
        status: "open",
        replies: [],
        payload: { decision: "approved", contentHash: contentHash(pins) },
        spliceByteOffset: 0,
      } as Annotation);
      if (!r.ok) throw new Error(r.error);
      return r.marker;
    }

    async function seed(): Promise<string> {
      await seedAt("eco.md", `${PROSE}${approval(PROSE)}`);
      const cap = lastSeed;
      expect(cap).not.toBeNull();
      return cap!.versionId;
    }

    async function put(content: string, baseVersionId: string): Promise<Record<string, unknown>> {
      const res = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/docs/eco.md`, {
        method: "PUT",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ content, baseVersionId }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as Record<string, unknown>;
    }

    it("a prose edit over a current approval names the signer", async () => {
      const v0 = await seed();
      const saved = await put(`${EDITED}${approval(PROSE)}`, v0);
      expect(saved["outdated"]).toEqual([{ name: "Grace Okafor", decision: "approved" }]);
    });

    it("a marker-only change names nobody", async () => {
      const v0 = await seed();
      const saved = await put(`${PROSE}${approval(PROSE)}\n`, v0);
      expect(saved).not.toHaveProperty("outdated");
    });
  });
});
