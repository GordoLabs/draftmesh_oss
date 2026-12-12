import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reset as resetMetrics, getCount } from "@draftmesh/platform/obs/metrics";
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

describe("marker mutation integration (DOCIO-005)", () => {
  let base: string;

  beforeEach(async () => {
    resetMetrics();
    base = await startHost();
  });

  afterEach(async () => {
    await host.close();
  });

  // ---------------------------------------------------------------------------
  // Test 1: Add a comment anchored to a passage (happy path)
  // ---------------------------------------------------------------------------

  it("add comment anchored to passage: new version captured, marker present in file", async () => {
    const seedContent = "We plan to ship by Q3 this year and finalize Q4 budget.\n";
    await seedAt("plan.md", seedContent);
    const v0cap = lastSeed;
    expect(v0cap).not.toBeNull();
    const v0 = v0cap!.versionId;

    const anchorQuote = "ship by Q3";
    const spliceByteOffset = seedContent.indexOf(anchorQuote) + anchorQuote.length;

    const logCountBefore = await countCommits();

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v0,
          type: "comment",
          anchor: { quote: anchorQuote, spliceByteOffset },
          payload: { text: "can we pull to Q2?" },
        }),
      }
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { marker: Annotation; versionId: string };
    expect(body.versionId).not.toBe(v0);
    const v1 = body.versionId;
    expect(typeof body.marker.id).toBe("string");
    expect(body.marker.type).toBe("comment");
    expect(body.marker.status).toBe("open");
    expect((body.marker.payload as { text: string }).text).toBe("can we pull to Q2?");

    // File contains exactly one new @draftmesh comment
    const fileContent = (await readText("plan.md"));
    expect(fileContent).toContain("<!-- @draftmesh");

    // Re-parsing yields the returned marker
    const reparsed = parseMarkers(fileContent);
    const found = reparsed.annotations.find((a) => a.id === body.marker.id);
    expect(found).toBeDefined();
    expect(found!.type).toBe("comment");
    expect((found!.payload as { text: string }).text).toBe("can we pull to Q2?");

    // Exactly one new version captured
    const logCountAfter = await countCommits();
    expect(logCountAfter).toBe(logCountBefore + 1);

    void v1;
  });

  // ---------------------------------------------------------------------------
  // Test 1b: Issue #284 — a hard-wrapped paragraph stays one paragraph
  // ---------------------------------------------------------------------------

  it("issue #284: a question anchored mid-sentence in a hard-wrapped paragraph lands AFTER the paragraph, not at the next line break", async () => {
    // The issue's bytes: markdown hard-wrapped at ~90 columns, as files that
    // live in git are. `<!--` opens a CommonMark HTML block that interrupts a
    // paragraph, so a marker parked at the next line break cut the paragraph
    // in two on every surface (and #254's blanking still leaves a blank line).
    const line1 = "Do I want last-write-wins, or a real three-way merge? Last-write-wins is twenty lines and";
    const line2 = "loses data. A merge is a week and I would have to write conflict UI.";
    const paragraph = `${line1}\n${line2}`;
    const seedContent = `${paragraph}\n\nA second paragraph that must stay a second paragraph.\n`;
    await seedAt("merge.md", seedContent);
    const v0cap = lastSeed;
    expect(v0cap).not.toBeNull();
    const v0 = v0cap!.versionId;

    // The sentence as selected in the raw buffer — it spans the hard wrap.
    const anchorQuote = "Last-write-wins is twenty lines and\nloses data.";
    const spliceByteOffset = seedContent.indexOf(anchorQuote) + anchorQuote.length;

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/merge.md/markers`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v0,
          type: "question",
          anchor: { quote: anchorQuote, spliceByteOffset },
          payload: { prompt: "Which one?" },
        }),
      }
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { marker: Annotation; versionId: string };
    expect(body.marker.orphaned ?? false).toBe(false);

    const fileContent = (await readText("merge.md"));
    const markerLine = fileContent.split("\n").find((l) => l.startsWith("<!-- @draftmesh"));
    expect(markerLine).toBeDefined();
    // The marker follows the "conflict UI." line — never "…twenty lines and" /
    // marker / "loses data." — and the blank-line gap after it is intact.
    expect(fileContent).toBe(`${paragraph}\n${markerLine}\n\nA second paragraph that must stay a second paragraph.\n`);
    expect(fileContent).not.toContain(`${line1}\n<!--`);

    // A reply re-splices through the same path: byte-stable, the marker
    // neither moves nor grows prose.
    const replyRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/merge.md/markers/${body.marker.id}`,
      {
        method: "PATCH",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ baseVersionId: body.versionId, addReply: { text: "the merge" } }),
      }
    );
    expect(replyRes.status).toBe(200);
    const afterReply = (await readText("merge.md"));
    expect(afterReply.split("\n").filter((l) => !l.startsWith("<!-- @draftmesh")).join("\n")).toBe(seedContent);
    expect(afterReply.indexOf("<!-- @draftmesh")).toBe(fileContent.indexOf("<!-- @draftmesh"));
  });

  // ---------------------------------------------------------------------------
  // Test 2: Reply then resolve
  // ---------------------------------------------------------------------------

  it("reply then resolve: two versions captured in order, marker state correct", async () => {
    // Seed plan.md with V0
    const seedContent = "We plan to ship by Q3 this year.\n";
    await seedAt("plan.md", seedContent);
    const v0cap = lastSeed;
    const v0 = v0cap!.versionId;

    const anchorQuote = "ship by Q3";
    const spliceByteOffset = seedContent.indexOf(anchorQuote) + anchorQuote.length;

    // Add comment → V1
    const addRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v0,
          type: "comment",
          anchor: { quote: anchorQuote, spliceByteOffset },
          payload: { text: "can we pull to Q2?" },
        }),
      }
    );
    expect(addRes.status).toBe(200);
    const addBody = (await addRes.json()) as { marker: Annotation; versionId: string };
    const c1Id = addBody.marker.id;
    const v1 = addBody.versionId;

    // Reply → V2
    const replyRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers/${c1Id}`,
      {
        method: "PATCH",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v1,
          addReply: { text: "Q2 infeasible until spikes clear" },
        }),
      }
    );
    expect(replyRes.status).toBe(200);
    const replyBody = (await replyRes.json()) as { marker: Annotation; versionId: string };
    expect(replyBody.marker.replies).toHaveLength(1);
    expect(replyBody.marker.replies[0]?.text).toBe("Q2 infeasible until spikes clear");
    const v2 = replyBody.versionId;
    expect(v2).not.toBe(v1);

    // Resolve → V3
    const resolveRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers/${c1Id}`,
      {
        method: "PATCH",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v2,
          status: "resolved",
        }),
      }
    );
    expect(resolveRes.status).toBe(200);
    const resolveBody = (await resolveRes.json()) as { marker: Annotation; versionId: string };
    expect(resolveBody.marker.status).toBe("resolved");
    const v3 = resolveBody.versionId;
    expect(v3).not.toBe(v2);

    // File has the marker with status resolved
    const fileContent = (await readText("plan.md"));
    const reparsed = parseMarkers(fileContent);
    const final = reparsed.annotations.find((a) => a.id === c1Id);
    expect(final).toBeDefined();
    expect(final!.status).toBe("resolved");
    expect(final!.replies).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------
  // Test 3: Stale base is refused (optimistic concurrency — binding)
  // ---------------------------------------------------------------------------

  it("stale base: PATCH at V1 after doc advanced to V2 returns 412", async () => {
    // Seed V0
    const seedContent = "The plan has several milestones.\n";
    await seedAt("plan.md", seedContent);
    const v0cap = lastSeed;
    const v0 = v0cap!.versionId;

    // Add comment → V1
    const addRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v0,
          type: "comment",
          anchor: { quote: "milestones", spliceByteOffset: seedContent.indexOf("milestones") + "milestones".length },
          payload: { text: "need dates on these" },
        }),
      }
    );
    expect(addRes.status).toBe(200);
    const addBody = (await addRes.json()) as { marker: Annotation; versionId: string };
    const c1Id = addBody.marker.id;
    const v1 = addBody.versionId;

    // Advance doc to V2 out-of-band
    const v2Content = (await readText("plan.md"));
    const v2Updated = v2Content + "<!-- extra -->";
    await seedAt("plan.md", v2Updated);
    const v2cap = lastSeed;
    expect(v2cap).not.toBeNull();

    const v2OnDisk = (await readText("plan.md"));

    // PATCH at stale V1
    const patchRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers/${c1Id}`,
      {
        method: "PATCH",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v1,
          status: "resolved",
        }),
      }
    );
    expect(patchRes.status).toBe(412);
    const patchBody = (await patchRes.json()) as Record<string, unknown>;
    expect(patchBody["code"]).toBe("precondition_failed");
    expect(patchBody["action"]).toBe("repull_reapply");
    expect(typeof patchBody["message"]).toBe("string");

    // On-disk doc still equals V2 bytes
    const onDisk = (await readText("plan.md"));
    expect(onDisk).toBe(v2OnDisk);
  });

  // ---------------------------------------------------------------------------
  // Test 4: `-->` injection guard
  // ---------------------------------------------------------------------------

  it("comment with --> in text is refused 400, doc unchanged", async () => {
    const seedContent = "# Proposal\nSome important text here.\n";
    await seedAt("proposal.md", seedContent);
    const v0cap = lastSeed;
    const v0 = v0cap!.versionId;

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/proposal.md/markers`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v0,
          type: "comment",
          anchor: { quote: "important text", spliceByteOffset: seedContent.indexOf("important text") + "important text".length },
          payload: { text: "is this --> okay?" },
        }),
      }
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("bad_request");

    // Document unchanged
    const onDisk = (await readText("proposal.md"));
    expect(onDisk).toBe(seedContent);

    // File is structurally valid (no broken markers)
    const reparsed = parseMarkers(onDisk);
    expect(reparsed.degradedCount).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // Test 5: Graceful degradation (corrupt marker in doc)
  // ---------------------------------------------------------------------------

  it("adding a comment to a doc with a corrupt marker succeeds, corrupt bytes unchanged", async () => {
    const validMarker = `<!-- @draftmesh{"type":"comment","id":"c-valid","author":null,"status":"open","payload":{"text":"existing comment"}} -->`;
    const corruptMarker = `<!-- @draftmesh{CORRUPT -->`;
    const seedContent = `# Doc\n${validMarker}\nSome prose here.\n${corruptMarker}\nMore prose.\n`;

    await seedAt("doc.md", seedContent);
    const v0cap = lastSeed;
    const v0 = v0cap!.versionId;

    // Verify corrupt marker count
    const initialParsed = parseMarkers(seedContent);
    expect(initialParsed.degradedCount).toBe(1);

    const spliceAt = seedContent.indexOf("Some prose here.") + "Some prose here.".length;

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/doc.md/markers`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v0,
          type: "comment",
          anchor: { quote: "Some prose here.", spliceByteOffset: spliceAt },
          payload: { text: "new comment on prose" },
        }),
      }
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { marker: Annotation; versionId: string };
    expect(body.marker.type).toBe("comment");

    const fileContent = (await readText("doc.md"));

    // New marker is present
    const reparsed = parseMarkers(fileContent);
    const found = reparsed.annotations.find((a) => a.id === body.marker.id);
    expect(found).toBeDefined();

    // Corrupt bytes are unchanged verbatim
    expect(fileContent).toContain(corruptMarker);

    // Degraded count still 1 (corrupt marker still there)
    expect(reparsed.degradedCount).toBe(1);
  });

  // ---------------------------------------------------------------------------
  // Test 6: Re-anchoring — marker follows moved prose and orphans when gone
  // ---------------------------------------------------------------------------

  it("re-anchoring (a): anchor quote moves — marker re-binds to tail of surviving quote", async () => {
    // Seed with "ship by Q3" mid-document
    const seedContent = "Intro paragraph.\nWe plan to ship by Q3 this year.\nFinal paragraph.\n";
    await seedAt("plan.md", seedContent);
    const v0cap = lastSeed;
    const v0 = v0cap!.versionId;

    const anchorQuote = "ship by Q3";
    const spliceAt = seedContent.indexOf(anchorQuote) + anchorQuote.length;

    // Add comment at V0
    const addRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v0,
          type: "comment",
          anchor: { quote: anchorQuote, spliceByteOffset: spliceAt },
          payload: { text: "is Q3 firm?" },
        }),
      }
    );
    expect(addRes.status).toBe(200);
    const addBody = (await addRes.json()) as { marker: Annotation; versionId: string };
    const c1Id = addBody.marker.id;
    const v1 = addBody.versionId;

    // Read the current file content and re-write it with "ship by Q3" moved to a new location
    const afterAddContent = (await readText("plan.md"));

    // Build new content: move the quote to the end, keep the marker somewhere
    // We need the file to contain the c1 marker in it (so PATCH can find it)
    // and "ship by Q3" in a new position
    const newDocContent =
      "Intro paragraph.\nFinal paragraph.\nWe plan to ship by Q3.\n" +
      // insert the old c1 marker still there so patchMarker can find it
      afterAddContent.slice(afterAddContent.indexOf("<!-- @draftmesh"));

    await seedAt("plan.md", newDocContent);
    const v2cap = lastSeed;
    const v2 = v2cap!.versionId;

    // PATCH c1 (resolve) at V2
    const patchRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers/${c1Id}`,
      {
        method: "PATCH",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ baseVersionId: v2, status: "resolved" }),
      }
    );
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as { marker: Annotation; versionId: string };
    expect(patchBody.marker.orphaned).toBeFalsy();

    // In the resulting file, the c1 comment should appear after the prose "ship by Q3"
    // (not inside a comment). Find the prose occurrence of the quote by searching
    // only the non-comment parts of the document.
    const finalContent = (await readText("plan.md"));

    // Parse to confirm c1 is present and not orphaned
    const finalParsed = parseMarkers(finalContent);
    const finalMarker = finalParsed.annotations.find((a) => a.id === c1Id);
    expect(finalMarker).toBeDefined();
    expect(finalMarker!.status).toBe("resolved");

    // Find the prose occurrence of "ship by Q3" (outside any comment)
    // The prose part before any comments should contain "ship by Q3"
    const stripComments = (s: string): string =>
      s.replace(/<!--[\s\S]*?-->/g, (m) => " ".repeat(m.length));
    const proseOnly = stripComments(finalContent);
    const proseQuoteIdx = proseOnly.indexOf(anchorQuote);
    expect(proseQuoteIdx).toBeGreaterThan(-1);

    // The c1 marker's splice offset should be at or after the prose quote end
    const proseQuoteEnd = proseQuoteIdx + anchorQuote.length;
    expect(finalMarker!.spliceByteOffset).toBeGreaterThanOrEqual(proseQuoteEnd);
  });

  it("re-anchoring (b): anchor quote removed entirely — marker flagged orphaned", async () => {
    // Seed with "ship by Q3" in content
    const seedContent = "We plan to ship by Q3 this year.\n";
    await seedAt("plan.md", seedContent);
    const v0cap = lastSeed;
    const v0 = v0cap!.versionId;

    const anchorQuote = "ship by Q3";
    const spliceAt = seedContent.indexOf(anchorQuote) + anchorQuote.length;

    // Add comment at V0
    const addRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v0,
          type: "comment",
          anchor: { quote: anchorQuote, spliceByteOffset: spliceAt },
          payload: { text: "is Q3 firm?" },
        }),
      }
    );
    expect(addRes.status).toBe(200);
    const addBody = (await addRes.json()) as { marker: Annotation; versionId: string };
    const c1Id = addBody.marker.id;
    const v1 = addBody.versionId;

    // Read current file content and rewrite WITHOUT the quote "ship by Q3"
    const afterAddContent = (await readText("plan.md"));
    // Build new content: replace "ship by Q3" with something else, keep the c1 marker
    const markerPart = afterAddContent.slice(afterAddContent.indexOf("<!-- @draftmesh"));
    const newDocContent = "We plan to ship on time this year.\n" + markerPart;

    await seedAt("plan.md", newDocContent);
    const v2cap = lastSeed;
    const v2 = v2cap!.versionId;

    // Verify quote is gone from non-marker prose
    expect(newDocContent.replace(markerPart, "")).not.toContain(anchorQuote);

    // PATCH c1 (resolve) at V2
    const patchRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers/${c1Id}`,
      {
        method: "PATCH",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ baseVersionId: v2, status: "resolved" }),
      }
    );
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as { marker: Annotation; versionId: string };

    // Marker is flagged orphaned
    expect(patchBody.marker.orphaned).toBe(true);

    // Prose is otherwise unchanged (non-marker content preserved)
    const finalContent = (await readText("plan.md"));
    expect(finalContent).toContain("We plan to ship on time this year.");

    void v1;
  });

  // ---------------------------------------------------------------------------
  // Test 7: Edge cases
  // ---------------------------------------------------------------------------

  it("empty comment text on POST returns 400", async () => {
    const seedContent = "Some content here.\n";
    await seedAt("doc.md", seedContent);
    const v0cap = lastSeed;
    const v0 = v0cap!.versionId;

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/doc.md/markers`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v0,
          type: "comment",
          anchor: { quote: "content", spliceByteOffset: seedContent.indexOf("content") + "content".length },
          payload: { text: "   " },
        }),
      }
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("bad_request");
  });

  it("resolving an already-resolved marker is idempotent — no new version", async () => {
    // Seed and add a comment
    const seedContent = "Milestone plan here.\n";
    await seedAt("doc.md", seedContent);
    const v0cap = lastSeed;
    const v0 = v0cap!.versionId;

    const addRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/doc.md/markers`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v0,
          type: "comment",
          anchor: { quote: "Milestone", spliceByteOffset: seedContent.indexOf("Milestone") + "Milestone".length },
          payload: { text: "needs a date" },
        }),
      }
    );
    expect(addRes.status).toBe(200);
    const addBody = (await addRes.json()) as { marker: Annotation; versionId: string };
    const c1Id = addBody.marker.id;
    const v1 = addBody.versionId;

    // Resolve once → V2
    const res1 = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/doc.md/markers/${c1Id}`,
      {
        method: "PATCH",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ baseVersionId: v1, status: "resolved" }),
      }
    );
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as { marker: Annotation; versionId: string };
    const v2 = body1.versionId;
    expect(v2).not.toBe(v1);

    const logCountAtV2 = await countCommits();

    // Resolve again at V2 — idempotent, no new version
    const res2 = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/doc.md/markers/${c1Id}`,
      {
        method: "PATCH",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ baseVersionId: v2, status: "resolved" }),
      }
    );
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as { marker: Annotation; versionId: string };
    // versionId must equal v2 (no new commit)
    expect(body2.versionId).toBe(v2);

    const logCountAfter = await countCommits();
    expect(logCountAfter).toBe(logCountAtV2);
  });

  it("PATCH a non-existent marker id returns 404", async () => {
    const seedContent = "Some content.\n";
    await seedAt("doc.md", seedContent);

    // Need a valid versionId to pass baseVersionId check
    const v0cap = lastSeed;
    // Use the seed version
    const currentContent = (await readText("doc.md"));
    void currentContent;

    // We need to get a valid version. Let's write via PUT first
    const setupRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/doc.md`,
      {
        method: "GET",
        headers: authedHeaders(fixture.ownerToken),
      }
    );
    expect(setupRes.status).toBe(200);
    const setupBody = (await setupRes.json()) as { versionId: string };
    const v0 = setupBody.versionId;

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/doc.md/markers/nonexistent-id`,
      {
        method: "PATCH",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ baseVersionId: v0, status: "resolved" }),
      }
    );

    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("not_found");

    void v0cap;
  });

  it("PATCH a degraded/corrupt marker returns 404", async () => {
    // A corrupt marker is not included in parsed.annotations (degraded)
    const corruptMarker = `<!-- @draftmesh{CORRUPT_JSON -->`;
    const seedContent = `# Doc\n${corruptMarker}\nSome prose.\n`;

    await seedAt("doc.md", seedContent);
    const v0cap = lastSeed;
    const v0 = v0cap!.versionId;

    // Verify the corrupt marker is degraded
    const parsed = parseMarkers(seedContent);
    expect(parsed.degradedCount).toBe(1);
    expect(parsed.annotations).toHaveLength(0); // no valid annotations from this

    // Attempt to PATCH using an id that would match if it were valid
    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/doc.md/markers/some-id`,
      {
        method: "PATCH",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ baseVersionId: v0, status: "resolved" }),
      }
    );

    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("not_found");
  });

  it("empty reply text on PATCH returns 400", async () => {
    const seedContent = "Some prose to comment on.\n";
    await seedAt("doc.md", seedContent);
    const v0cap = lastSeed;
    const v0 = v0cap!.versionId;

    // Add a comment first
    const addRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/doc.md/markers`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v0,
          type: "comment",
          anchor: { quote: "prose", spliceByteOffset: seedContent.indexOf("prose") + "prose".length },
          payload: { text: "needs more detail" },
        }),
      }
    );
    expect(addRes.status).toBe(200);
    const addBody = (await addRes.json()) as { marker: Annotation; versionId: string };
    const c1Id = addBody.marker.id;
    const v1 = addBody.versionId;

    // PATCH with empty reply
    const patchRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/doc.md/markers/${c1Id}`,
      {
        method: "PATCH",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v1,
          addReply: { text: "  " },
        }),
      }
    );
    expect(patchRes.status).toBe(400);
    const body = (await patchRes.json()) as Record<string, unknown>;
    expect(body["code"]).toBe("bad_request");
  });

  // ---------------------------------------------------------------------------
  // Test 8: GFM table — splice inside a table row is relocated past the row end
  // ---------------------------------------------------------------------------

  it("comment offset inside a GFM table row: table stays valid, marker.splice.relocated incremented", async () => {
    // Build a doc with a GFM table. The quote lives in the table header row.
    // We deliberately aim the spliceByteOffset at the middle of the header row.
    const tableHeader = "| Feature | Status |";
    const tableSep    = "| ------- | ------ |";
    const tableRow1   = "| Auth    | done   |";
    const tableRow2   = "| Search  | open   |";
    const seedContent = [tableHeader, tableSep, tableRow1, tableRow2, ""].join("\n");

    await seedAt("table.md", seedContent);
    const v0cap = lastSeed;
    expect(v0cap).not.toBeNull();
    const v0 = v0cap!.versionId;

    // The anchor quote is the word "Feature" found in the header row.
    const anchorQuote = "Feature";
    // spliceByteOffset lands inside the table header row — right after "Feature".
    const spliceByteOffset = seedContent.indexOf(anchorQuote) + anchorQuote.length;

    // Confirm the offset is in the middle of the header row (not at a line boundary).
    const lineOfOffset = seedContent.slice(0, spliceByteOffset).split("\n").pop() ?? "";
    expect(lineOfOffset).toContain("|");

    const relocatedCountBefore = getCount("marker.splice.relocated");

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/table.md/markers`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v0,
          type: "comment",
          anchor: { quote: anchorQuote, spliceByteOffset },
          payload: { text: "column header looks good" },
        }),
      }
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { marker: Annotation; versionId: string };
    expect(body.marker.type).toBe("comment");

    // The relocated counter must have incremented exactly once.
    expect(getCount("marker.splice.relocated")).toBe(relocatedCountBefore + 1);

    // Read the on-disk file and verify the table structure is intact.
    const fileContent = (await readText("table.md"));

    // All table rows must still be present verbatim — none were split mid-row.
    expect(fileContent).toContain(tableHeader);
    expect(fileContent).toContain(tableSep);
    expect(fileContent).toContain(tableRow1);
    expect(fileContent).toContain(tableRow2);

    // The marker must not be spliced mid-row — it must appear on its own line.
    // Locate the marker by its opening token.
    const markerIdx = fileContent.indexOf("<!-- @draftmesh");
    expect(markerIdx).toBeGreaterThan(-1);
    // The character immediately before the marker must be a newline (the marker
    // was pushed to a line boundary by the table-row relocation).
    const charBefore = markerIdx > 0 ? fileContent[markerIdx - 1] : "\n";
    expect(charBefore).toBe("\n");
    // The character immediately after the closing "-->" of the marker must also be
    // a newline or EOF — the marker must not be glued to the following prose line.
    const markerEnd = fileContent.indexOf("-->", markerIdx);
    expect(markerEnd).toBeGreaterThan(-1);
    const charAfterMarker = markerEnd + 3 < fileContent.length ? fileContent[markerEnd + 3] : "\n";
    expect(charAfterMarker).toBe("\n");

    // The marker round-trips through parseMarkers with no degradation.
    const reparsed = parseMarkers(fileContent);
    expect(reparsed.degradedCount).toBe(0);
    const found = reparsed.annotations.find((a) => a.id === body.marker.id);
    expect(found).toBeDefined();
    expect((found!.payload as { text: string }).text).toBe("column header looks good");
  });

  // ---------------------------------------------------------------------------
  // Test 9: plain prose re-anchor — marker.splice.relocated must NOT fire
  // ---------------------------------------------------------------------------

  it("ordinary quote re-anchor (no structural relocation needed) does not increment marker.splice.relocated", async () => {
    // A simple doc where the quote resolves to an exact line boundary (no table,
    // no fence, no list prefix). The offset the client sends may differ from the
    // true quote tail, but since no structural step fires, the relocated counter
    // must stay unchanged.
    const seedContent = "First line.\nThe quick brown fox.\nLast line.\n";
    await seedAt("prose.md", seedContent);
    const v0cap = lastSeed;
    expect(v0cap).not.toBeNull();
    const v0 = v0cap!.versionId;

    const anchorQuote = "quick brown fox";
    // Deliberately pass a spliceByteOffset that does NOT equal the real quote tail
    // so that re-anchoring actually moves the offset — but no structural step fires.
    const wrongOffset = 0;

    const relocatedBefore = getCount("marker.splice.relocated");

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/prose.md/markers`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v0,
          type: "comment",
          anchor: { quote: anchorQuote, spliceByteOffset: wrongOffset },
          payload: { text: "great metaphor" },
        }),
      }
    );

    expect(res.status).toBe(200);
    // The relocated counter must NOT have changed — re-anchoring is not relocation.
    expect(getCount("marker.splice.relocated")).toBe(relocatedBefore);
  });

  // ---------------------------------------------------------------------------
  // Test 9b: PATCH on a comment anchored in a MULTI-ROW table keeps the table
  // valid — the patch path must apply the same full-table-block walk as add,
  // not just markdownSafeOffset's single-step (which would land between rows).
  // ---------------------------------------------------------------------------

  it("patch (reply/resolve) of a comment anchored in a multi-row table never splices between table rows", async () => {
    const tableHeader = "| Feature | Status |";
    const tableSep    = "| ------- | ------ |";
    const tableRow1   = "| Auth    | done   |";
    const tableRow2   = "| Search  | open   |";
    const tableBlock  = [tableHeader, tableSep, tableRow1, tableRow2].join("\n");
    const seedContent = `${tableBlock}\n`;

    await seedAt("table-patch.md", seedContent);
    const v0 = lastSeed!.versionId;

    // Anchor the comment to a cell in row 1 ("Auth"), so re-anchoring on PATCH
    // resolves back INSIDE the multi-row table.
    const anchorQuote = "Auth";
    const spliceByteOffset = seedContent.indexOf(anchorQuote) + anchorQuote.length;

    const addRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/table-patch.md/markers`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v0,
          type: "comment",
          anchor: { quote: anchorQuote, spliceByteOffset },
          payload: { text: "is auth really done?" },
        }),
      }
    );
    expect(addRes.status).toBe(200);
    const addBody = (await addRes.json()) as { marker: Annotation; versionId: string };
    const c1Id = addBody.marker.id;

    // After ADD the whole table block must still be contiguous.
    expect((await readText("table-patch.md"))).toContain(tableBlock);

    // PATCH: resolve the comment. This re-anchors "Auth" back into the table and
    // must again walk past the WHOLE table — not stop on the separator/next row.
    const patchRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/table-patch.md/markers/${c1Id}`,
      {
        method: "PATCH",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ baseVersionId: addBody.versionId, status: "resolved" }),
      }
    );
    expect(patchRes.status).toBe(200);

    const fileContent = (await readText("table-patch.md"));
    // BINDING: the four table rows remain consecutive — no marker landed between
    // them (the bug this test guards: patch omitting resolveTableSafeOffset).
    expect(fileContent).toContain(tableBlock);
    // No marker may appear inside a pipe row.
    for (const line of fileContent.split("\n")) {
      if (line.includes("|")) expect(line).not.toContain("<!--");
    }
    // Marker round-trips and is resolved.
    const reparsed = parseMarkers(fileContent);
    expect(reparsed.degradedCount).toBe(0);
    const found = reparsed.annotations.find((a) => a.id === c1Id);
    expect(found?.status).toBe("resolved");
  });

  // ---------------------------------------------------------------------------
  // Test 9c: a document with NO trailing newline — the marker must land on its
  // own line, never glued onto the last prose line as inline content, and the
  // prose bytes must stay exactly as written. Since #738 the writer does that by
  // parking the marker BEFORE the final root block ("<m>\n" + doc) rather than
  // appending it after a manufactured newline, so the strip/contentHash round
  // trip gives the unterminated file back byte for byte (pinned at the engine
  // level in marker-ops-paragraph-boundary.test.ts).
  // ---------------------------------------------------------------------------

  it("comment on a doc with no trailing newline: marker lands on its own line, not glued to prose", async () => {
    const seedContent = "The quick brown fox"; // deliberately NO trailing \n
    await seedAt("no-nl.md", seedContent);
    const v0 = lastSeed!.versionId;

    const anchorQuote = "fox";
    const spliceByteOffset = seedContent.length; // tail of doc

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/no-nl.md/markers`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v0,
          type: "comment",
          anchor: { quote: anchorQuote, spliceByteOffset },
          payload: { text: "nice fox" },
        }),
      }
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { marker: Annotation; versionId: string };

    const fileContent = (await readText("no-nl.md"));
    // The prose line must remain intact and NOT be glued to the marker.
    expect(fileContent).not.toContain("fox<!--");
    // The marker is a whole line of its own: it opens at a line start and its
    // closer is followed by a newline, then the untouched prose line.
    const markerIdx = fileContent.indexOf("<!-- @draftmesh");
    expect(markerIdx).toBeGreaterThanOrEqual(0);
    expect(markerIdx === 0 || fileContent[markerIdx - 1] === "\n").toBe(true);
    const markerLine = fileContent.slice(markerIdx, fileContent.indexOf("\n", markerIdx));
    expect(markerLine.endsWith("-->")).toBe(true);
    // Exact shape: every original byte survives, no prose newline is invented,
    // and the file stays unterminated.
    expect(fileContent).toBe(`${markerLine}\n${seedContent}`);
    expect(fileContent.split("\n")).toContain("The quick brown fox");
    // Round-trips cleanly.
    const reparsed = parseMarkers(fileContent);
    expect(reparsed.degradedCount).toBe(0);
    expect(reparsed.annotations.find((a) => a.id === body.marker.id)).toBeDefined();
  });

  // ---------------------------------------------------------------------------
  // Test A: Multi-cell GFM table quote — anchor spanning interior pipes
  // ---------------------------------------------------------------------------

  it("multi-cell quote add: entire data row as anchor keeps table valid, marker on own line after table block", async () => {
    // Build a GFM table with header + separator + 3 data rows.
    const tableHeader = "| ID       | Description          | Status |";
    const tableSep    = "| -------- | -------------------- | ------ |";
    const tableRow1   = "| CHAT-010 | Adapter read-failure | done   |";
    const tableRow2   = "| CHAT-011 | Retry backoff        | open   |";
    const tableRow3   = "| CHAT-012 | Timeout handling     | open   |";
    const tableBlock  = [tableHeader, tableSep, tableRow1, tableRow2, tableRow3].join("\n");
    const seedContent = `${tableBlock}\n`;

    await seedAt("tasks.md", seedContent);
    const v0cap = lastSeed;
    expect(v0cap).not.toBeNull();
    const v0 = v0cap!.versionId;

    // The anchor quote is the RAW source slice covering all cells of tableRow1,
    // including the interior pipes. spliceByteOffset lands inside that same row.
    const anchorQuote = tableRow1; // "| CHAT-010 | Adapter read-failure | done   |"
    const rowStart = seedContent.indexOf(anchorQuote);
    expect(rowStart).toBeGreaterThan(-1);
    // Place the splice offset somewhere in the middle of the row.
    const spliceByteOffset = rowStart + Math.floor(anchorQuote.length / 2);

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/tasks.md/markers`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v0,
          type: "comment",
          anchor: { quote: anchorQuote, spliceByteOffset },
          payload: { text: "verify this is truly done" },
        }),
      }
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { marker: Annotation; versionId: string };
    expect(typeof body.marker.id).toBe("string");
    expect(body.versionId).not.toBe(v0);

    // Exactly one new version.
    expect(body.versionId).not.toBe(v0);

    const fileContent = (await readText("tasks.md"));

    // All original table rows must be present verbatim on disk — none were split.
    expect(fileContent).toContain(tableHeader);
    expect(fileContent).toContain(tableSep);
    expect(fileContent).toContain(tableRow1);
    expect(fileContent).toContain(tableRow2);
    expect(fileContent).toContain(tableRow3);

    // The marker must appear on its own line AFTER the whole table block.
    // charBefore the marker opener must be '\n'.
    const markerIdx = fileContent.indexOf("<!-- @draftmesh");
    expect(markerIdx).toBeGreaterThan(-1);
    const charBefore = markerIdx > 0 ? fileContent[markerIdx - 1] : "\n";
    expect(charBefore).toBe("\n");

    // The marker must not appear inside any GENUINE table row. The marker's own
    // standalone `<!-- @draftmesh … -->` line legitimately contains pipes here
    // (its serialized anchor quote IS the whole row `| CHAT-010 | … |`), so it
    // is excluded: a genuine table row is a pipe line that is not itself an
    // HTML-comment line.
    for (const line of fileContent.split("\n")) {
      if (line.includes("|") && !line.trimStart().startsWith("<!--")) {
        expect(line).not.toContain("<!--");
      }
    }

    // The marker must appear after the entire table block, not between rows.
    const tableBlockEndIdx = fileContent.indexOf(tableRow3) + tableRow3.length;
    expect(markerIdx).toBeGreaterThan(tableBlockEndIdx);

    // The marker round-trips through parseMarkers with no degradation.
    const reparsed = parseMarkers(fileContent);
    expect(reparsed.degradedCount).toBe(0);
    const found = reparsed.annotations.find((a) => a.id === body.marker.id);
    expect(found).toBeDefined();
    expect((found!.payload as { text: string }).text).toBe("verify this is truly done");
  });

  // ---------------------------------------------------------------------------
  // Test B: Orphan on table row deletion — marker must not re-paint onto a
  // surviving row when its anchor quote no longer exists in the document.
  // ---------------------------------------------------------------------------

  it("orphan on table change: deleting the anchored row orphans the marker, not re-painted onto another row", async () => {
    // Build the same three-row table used in Test A.
    const tableHeader = "| ID       | Description          | Status |";
    const tableSep    = "| -------- | -------------------- | ------ |";
    const tableRow1   = "| CHAT-010 | Adapter read-failure | done   |";
    const tableRow2   = "| CHAT-011 | Retry backoff        | open   |";
    const tableRow3   = "| CHAT-012 | Timeout handling     | open   |";
    const tableBlock  = [tableHeader, tableSep, tableRow1, tableRow2, tableRow3].join("\n");
    const seedContent = `${tableBlock}\n`;

    await seedAt("tasks-orphan.md", seedContent);
    const v0cap = lastSeed;
    expect(v0cap).not.toBeNull();
    const v0 = v0cap!.versionId;

    // Anchor the comment to the entire first data row (including interior pipes).
    const anchorQuote = tableRow1;
    const rowStart = seedContent.indexOf(anchorQuote);
    const spliceByteOffset = rowStart + Math.floor(anchorQuote.length / 2);

    // Step 1: POST the marker anchored to tableRow1 → v1.
    const addRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/tasks-orphan.md/markers`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v0,
          type: "comment",
          anchor: { quote: anchorQuote, spliceByteOffset },
          payload: { text: "check this row" },
        }),
      }
    );
    expect(addRes.status).toBe(200);
    const addBody = (await addRes.json()) as { marker: Annotation; versionId: string };
    const c1Id = addBody.marker.id;
    const v1 = addBody.versionId;

    // Step 2: Advance the document to a new version with tableRow1 DELETED.
    // Preserve the marker comment bytes that were inserted after the table.
    const afterAddContent = (await readText("tasks-orphan.md"));
    const markerPart = afterAddContent.slice(afterAddContent.indexOf("<!-- @draftmesh"));

    // New doc: tableRow1 is gone. tableRow2 and tableRow3 remain.
    const tableBlockWithoutRow1 = [tableHeader, tableSep, tableRow2, tableRow3].join("\n");
    const newDocContent = `${tableBlockWithoutRow1}\n${markerPart}`;

    // Verify that the anchor quote is no longer present in the prose (only in the marker).
    const proseWithoutMarker = newDocContent.replace(markerPart, "");
    expect(proseWithoutMarker).not.toContain(anchorQuote);

    await seedAt("tasks-orphan.md", newDocContent);
    const v2cap = lastSeed;
    expect(v2cap).not.toBeNull();
    const v2 = v2cap!.versionId;

    // Step 3: PATCH (resolve) the marker at v2. Since the anchor quote no longer
    // exists in the prose, the re-anchoring step must flag orphaned:true and must
    // NOT re-paint the marker onto any surviving row (tableRow2 or tableRow3).
    const patchRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/tasks-orphan.md/markers/${c1Id}`,
      {
        method: "PATCH",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ baseVersionId: v2, status: "resolved" }),
      }
    );
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as { marker: Annotation; versionId: string };

    // The marker must be flagged orphaned.
    expect(patchBody.marker.orphaned).toBe(true);

    // Verify on disk: surviving table rows remain intact and the marker is NOT
    // glued inside any pipe row (it should remain at end-of-doc, orphaned).
    const finalContent = (await readText("tasks-orphan.md"));
    expect(finalContent).toContain(tableHeader);
    expect(finalContent).toContain(tableSep);
    expect(finalContent).toContain(tableRow2);
    expect(finalContent).toContain(tableRow3);

    // tableRow1 must NOT be re-introduced as an actual table row. The orphaned
    // marker correctly PRESERVES its anchor quote (which is the whole row text)
    // in its own `<!-- … -->` comment line, so a naive substring check would
    // false-positive; assert no LINE equals the deleted row instead.
    const finalLines = finalContent.split("\n");
    expect(finalLines).not.toContain(tableRow1);

    // No marker may appear inside a GENUINE table row (the marker's own
    // standalone comment line — which holds the row text as its preserved quote
    // — is excluded).
    for (const line of finalLines) {
      if (line.includes("|") && !line.trimStart().startsWith("<!--")) {
        expect(line).not.toContain("<!--");
      }
    }

    // The marker must still round-trip cleanly (degradedCount remains 0). Note:
    // `orphaned` is a RESPONSE-ONLY flag (recomputed by re-anchoring on each
    // read, never serialized) — so it is asserted on the PATCH response above
    // (patchBody.marker.orphaned === true), not on the disk re-parse here. The
    // on-disk marker simply persists with its preserved anchor + resolved status.
    const reparsed = parseMarkers(finalContent);
    expect(reparsed.degradedCount).toBe(0);
    const found = reparsed.annotations.find((a) => a.id === c1Id);
    expect(found).toBeDefined();
    expect(found!.status).toBe("resolved");
    expect(found!.anchor).toBe(anchorQuote);

    void v1;
  });

  // ---------------------------------------------------------------------------
  // Test C: Cross-boundary quote — anchor starts in intro paragraph and
  // continues through the table header, delimiter, and into the first body cell.
  // spliceByteOffset is at the START of that quote (inside the intro paragraph).
  // Safe splice must push the marker past the whole table block.
  // ---------------------------------------------------------------------------

  it("cross-boundary quote (intro para → table header → delimiter → body cell): marker lands after whole table block, all rows intact, round-trips cleanly", async () => {
    // Build a doc: intro paragraph, blank line, then a multi-row GFM table.
    const introPara   = "Project overview: the table below tracks feature status.";
    const tableHeader = "| Feature | Status |";
    const tableSep    = "| ------- | ------ |";
    const tableRow1   = "| Auth    | done   |";
    const tableRow2   = "| Search  | open   |";
    const seedContent = [
      introPara,
      "",
      tableHeader,
      tableSep,
      tableRow1,
      tableRow2,
      "",
    ].join("\n");

    await seedAt("cross-boundary.md", seedContent);
    const v0cap = lastSeed;
    expect(v0cap).not.toBeNull();
    const v0 = v0cap!.versionId;

    // The anchor quote starts in the intro paragraph ("the table below tracks"),
    // continues across the blank line + table header + delimiter, and into the
    // first body cell. We build the quote as a raw substring from the intro
    // into tableRow1 so it genuinely crosses the paragraph/table boundary.
    // We pick the splice start (not end) as spliceByteOffset so it is clearly
    // inside the intro paragraph — not already past the table.
    const quoteStart  = "the table below tracks feature status.\n\n| Feature | Status |\n| ------- | ------ |\n| Auth";
    const anchorQuote = quoteStart;
    const spliceByteOffset = seedContent.indexOf(anchorQuote);
    expect(spliceByteOffset).toBeGreaterThan(-1);

    // Confirm the offset lands inside the intro paragraph (before the first pipe).
    const firstPipeIdx = seedContent.indexOf("|");
    expect(spliceByteOffset).toBeLessThan(firstPipeIdx);

    const res = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/cross-boundary.md/markers`,
      {
        method: "POST",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({
          baseVersionId: v0,
          type: "comment",
          anchor: { quote: anchorQuote, spliceByteOffset },
          payload: { text: "cross-boundary anchor accepted" },
        }),
      }
    );

    // (a) The POST must be accepted: exactly one marker returned with a new versionId.
    expect(res.status).toBe(200);
    const body = (await res.json()) as { marker: Annotation; versionId: string };
    expect(typeof body.marker.id).toBe("string");
    expect(body.versionId).not.toBe(v0);

    const fileContent = (await readText("cross-boundary.md"));

    // (b) The intro paragraph text must be present verbatim.
    expect(fileContent).toContain(introPara);

    // (b) Every table row (header, delimiter, both body rows) must be present
    // verbatim — safe splice must have placed the marker AFTER the whole table
    // block, never between any of its rows.
    expect(fileContent).toContain(tableHeader);
    expect(fileContent).toContain(tableSep);
    expect(fileContent).toContain(tableRow1);
    expect(fileContent).toContain(tableRow2);

    // The marker must not appear inside any genuine table row.
    for (const line of fileContent.split("\n")) {
      if (line.includes("|") && !line.trimStart().startsWith("<!--")) {
        expect(line).not.toContain("<!--");
      }
    }

    // The marker must appear after the entire table block (after tableRow2).
    const markerIdx = fileContent.indexOf("<!-- @draftmesh");
    expect(markerIdx).toBeGreaterThan(-1);
    const tableRow2EndIdx = fileContent.indexOf(tableRow2) + tableRow2.length;
    expect(markerIdx).toBeGreaterThan(tableRow2EndIdx);

    // (c) Re-reading the doc yields exactly one annotation (no degradation).
    const reparsed = parseMarkers(fileContent);
    expect(reparsed.degradedCount).toBe(0);
    expect(reparsed.annotations).toHaveLength(1);
    const found = reparsed.annotations.find((a) => a.id === body.marker.id);
    expect(found).toBeDefined();
    expect((found!.payload as { text: string }).text).toBe("cross-boundary anchor accepted");
  });

  // ---------------------------------------------------------------------------
  // Task 3: mentions / assignedTo plumbing through add/patch
  // ---------------------------------------------------------------------------

  it("add marker with mentions + assignedTo persists refs in file and response", async () => {
    const seedContent = "Decide the rollout order for Q3.\n";
    await seedAt("plan.md", seedContent);
    const v0 = lastSeed!.versionId;

    const anchorQuote = "rollout order";
    const spliceByteOffset = seedContent.indexOf(anchorQuote) + anchorQuote.length;

    const res = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers`, {
      method: "POST",
      headers: authedHeaders(fixture.ownerToken),
      body: JSON.stringify({
        baseVersionId: v0,
        type: "question",
        anchor: { quote: anchorQuote, spliceByteOffset },
        payload: { prompt: "Which region first?" },
        mentions: [{ name: "Maya", principalId: "01HMAYA", principalKind: "user" }],
        assignedTo: { name: "review-bot", principalId: "01HBOT", principalKind: "agent" },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { marker: Annotation; versionId: string };
    expect(body.marker.mentions).toEqual([{ name: "Maya", principalId: "01HMAYA", principalKind: "user" }]);
    expect(body.marker.assignedTo).toEqual({ name: "review-bot", principalId: "01HBOT", principalKind: "agent" });

    // File on disk round-trips the refs
    const onDisk = (await readText("plan.md"));
    const parsed = parseMarkers(onDisk);
    expect(parsed.annotations[0]!.assignedTo?.principalId).toBe("01HBOT");
  });

  it("reply to a QUESTION marker with mentions appends to replies[]", async () => {
    // Seed a doc containing a question marker directly
    const q = `<!-- @draftmesh{"type":"question","id":"c-q1","author":"A","status":"open","payload":{"prompt":"Which?"}} -->`;
    await seedAt("plan.md", `Line one.\n${q}\n`);
    const v0 = lastSeed!.versionId;

    const res = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers/c-q1`, {
      method: "PATCH",
      headers: authedHeaders(fixture.ownerToken),
      body: JSON.stringify({
        baseVersionId: v0,
        addReply: { text: "Region B first", mentions: [{ name: "Dana" }] },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { marker: Annotation; versionId: string };
    expect(body.marker.type).toBe("question");
    expect(body.marker.replies).toHaveLength(1);
    expect(body.marker.replies[0]!.text).toBe("Region B first");
    expect(body.marker.replies[0]!.mentions).toEqual([{ name: "Dana" }]);
  });

  it("assignedTo set, idempotent re-set (no-op), and clear", async () => {
    const c = `<!-- @draftmesh{"type":"comment","id":"c-a1","author":"A","status":"open","payload":{"text":"todo"}} -->`;
    await seedAt("plan.md", `Line one.\n${c}\n`);
    const v0 = lastSeed!.versionId;
    const url = `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers/c-a1`;

    // Set
    const set = await fetch(url, {
      method: "PATCH",
      headers: authedHeaders(fixture.ownerToken),
      body: JSON.stringify({ baseVersionId: v0, assignedTo: { name: "Maya", principalId: "01HMAYA" } }),
    });
    expect(set.status).toBe(200);
    const setBody = (await set.json()) as { marker: Annotation; versionId: string };
    expect(setBody.marker.assignedTo).toEqual({ name: "Maya", principalId: "01HMAYA" });

    // Idempotent re-set: same value → no new commit (versionId unchanged)
    const again = await fetch(url, {
      method: "PATCH",
      headers: authedHeaders(fixture.ownerToken),
      body: JSON.stringify({ baseVersionId: setBody.versionId, assignedTo: { name: "Maya", principalId: "01HMAYA" } }),
    });
    expect(again.status).toBe(200);
    const againBody = (await again.json()) as { marker: Annotation; versionId: string };
    expect(againBody.versionId).toBe(setBody.versionId);

    // Clear
    const clear = await fetch(url, {
      method: "PATCH",
      headers: authedHeaders(fixture.ownerToken),
      body: JSON.stringify({ baseVersionId: againBody.versionId, assignedTo: null }),
    });
    expect(clear.status).toBe(200);
    const clearBody = (await clear.json()) as { marker: Annotation; versionId: string };
    expect(clearBody.marker.assignedTo).toBeUndefined();
    const onDisk = (await readText("plan.md"));
    expect(onDisk).not.toContain("assignedTo");
  });

  // ---------------------------------------------------------------------------
  // Suggestion accept/reject via PATCH { action }
  // ---------------------------------------------------------------------------

  it("PATCH with action:'accept' returns 200 with versionId + content", async () => {
    const seedContent = "The quick brown fox jumps over the lazy dog.\n";
    await seedAt("plan.md", seedContent);
    const v0 = lastSeed!.versionId;

    const anchorQuote = "quick brown fox";
    const spliceByteOffset = seedContent.indexOf(anchorQuote) + anchorQuote.length;

    const addRes = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers`, {
      method: "POST",
      headers: authedHeaders(fixture.ownerToken),
      body: JSON.stringify({
        baseVersionId: v0,
        type: "suggestion",
        anchor: { quote: anchorQuote, spliceByteOffset },
        payload: { op: "replace", replacement: "swift red fox" },
      }),
    });
    expect(addRes.status).toBe(200);
    const addBody = (await addRes.json()) as { marker: Annotation; versionId: string };
    const markerId = addBody.marker.id;

    const decideRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers/${markerId}`,
      {
        method: "PATCH",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ baseVersionId: addBody.versionId, action: "accept" }),
      }
    );
    expect(decideRes.status).toBe(200);
    const decideBody = (await decideRes.json()) as { versionId: string; content: string };
    expect(typeof decideBody.versionId).toBe("string");
    expect(decideBody.content).toContain("swift red fox");
    expect(decideBody.content).not.toContain("quick brown fox");
    expect(decideBody.content).not.toContain("@draftmesh{");
    expect("marker" in decideBody).toBe(false);
  });

  // Issue #741 (stale-signoff spec D12): an Accept that changes signed text
  // says whose sign-off it put out of date; a Reject says nothing.
  it("PATCH action:'accept' over a current approval answers outdated", async () => {
    const prose = "The quick brown fox jumps over the lazy dog.\n";
    const approval = serializeMarker({
      type: "approval",
      id: "a-grace",
      author: "Grace Okafor",
      principalId: "01GRACE",
      principalKind: "user",
      timestamp: "2026-10-25T10:00:00.000Z",
      status: "open",
      replies: [],
      payload: { decision: "approved", contentHash: contentHash(prose) },
      spliceByteOffset: 0,
    } as Annotation);
    if (!approval.ok) throw new Error(approval.error);
    const seedContent = `${prose}${approval.marker}`;
    await seedAt("plan.md", seedContent);
    const v0 = lastSeed!.versionId;
    const anchorQuote = "quick brown fox";

    const addRes = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers`, {
      method: "POST",
      headers: authedHeaders(fixture.ownerToken),
      body: JSON.stringify({
        baseVersionId: v0,
        type: "suggestion",
        anchor: { quote: anchorQuote, spliceByteOffset: seedContent.indexOf(anchorQuote) + anchorQuote.length },
        payload: { op: "replace", replacement: "swift red fox" },
      }),
    });
    expect(addRes.status).toBe(200);
    const addBody = (await addRes.json()) as { marker: Annotation; versionId: string };

    const decideRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers/${addBody.marker.id}`,
      {
        method: "PATCH",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ baseVersionId: addBody.versionId, action: "accept" }),
      }
    );
    expect(decideRes.status).toBe(200);
    const decideBody = (await decideRes.json()) as { outdated?: unknown };
    expect(decideBody.outdated).toEqual([{ name: "Grace Okafor", decision: "approved" }]);
  });

  it("PATCH action:'accept' on an orphaned suggestion returns 409", async () => {
    const seedContent = "The quick brown fox jumps over the lazy dog.\n";
    await seedAt("plan.md", seedContent);
    const v0 = lastSeed!.versionId;

    const anchorQuote = "quick brown fox";
    const spliceByteOffset = seedContent.indexOf(anchorQuote) + anchorQuote.length;

    const addRes = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers`, {
      method: "POST",
      headers: authedHeaders(fixture.ownerToken),
      body: JSON.stringify({
        baseVersionId: v0,
        type: "suggestion",
        anchor: { quote: anchorQuote, spliceByteOffset },
        payload: { op: "replace", replacement: "swift red fox" },
      }),
    });
    expect(addRes.status).toBe(200);
    const addBody = (await addRes.json()) as { marker: Annotation; versionId: string };
    const markerId = addBody.marker.id;

    // Edit away the anchored prose (out-of-band) so the suggestion orphans.
    const contentAfterAdd = (await readText("plan.md"));
    const editedContent = contentAfterAdd.replace("quick brown fox", "completely different animal");
    await seedAt("plan.md", editedContent);
    const editedCap = lastSeed;
    expect(editedCap).not.toBeNull();
    const v1 = editedCap!.versionId;

    const decideRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers/${markerId}`,
      {
        method: "PATCH",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ baseVersionId: v1, action: "accept" }),
      }
    );
    expect(decideRes.status).toBe(409);
    const decideBody = (await decideRes.json()) as Record<string, unknown>;
    expect(decideBody["code"]).toBe("suggestion_orphaned");

    const onDisk = (await readText("plan.md"));
    expect(onDisk).toBe(editedContent);
  });

  it("PATCH action with a stale baseVersionId returns 412", async () => {
    const seedContent = "The quick brown fox jumps over the lazy dog.\n";
    await seedAt("plan.md", seedContent);
    const v0 = lastSeed!.versionId;

    const anchorQuote = "quick brown fox";
    const spliceByteOffset = seedContent.indexOf(anchorQuote) + anchorQuote.length;

    const addRes = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers`, {
      method: "POST",
      headers: authedHeaders(fixture.ownerToken),
      body: JSON.stringify({
        baseVersionId: v0,
        type: "suggestion",
        anchor: { quote: anchorQuote, spliceByteOffset },
        payload: { op: "replace", replacement: "swift red fox" },
      }),
    });
    expect(addRes.status).toBe(200);
    const addBody = (await addRes.json()) as { marker: Annotation; versionId: string };
    const markerId = addBody.marker.id;
    const staleBase = addBody.versionId;

    // Advance the doc out-of-band so staleBase is no longer HEAD.
    const contentAfterAdd = (await readText("plan.md"));
    await seedAt("plan.md", contentAfterAdd + "<!-- extra -->");
    const advancedCap = lastSeed;
    expect(advancedCap).not.toBeNull();
    const onDiskBefore = (await readText("plan.md"));

    const decideRes = await fetch(
      `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers/${markerId}`,
      {
        method: "PATCH",
        headers: authedHeaders(fixture.ownerToken),
        body: JSON.stringify({ baseVersionId: staleBase, action: "accept" }),
      }
    );
    expect(decideRes.status).toBe(412);
    const decideBody = (await decideRes.json()) as Record<string, unknown>;
    expect(decideBody["code"]).toBe("precondition_failed");

    const onDiskAfter = (await readText("plan.md"));
    expect(onDiskAfter).toBe(onDiskBefore);
  });

  // ---------------------------------------------------------------------------
  // #1188: an author edits their own reply; another principal's is refused.
  // ---------------------------------------------------------------------------
  it("editReply: 200 on the caller's own reply (id + timestamp kept), 403 not_reply_author on another's", async () => {
    // A canonical comment carrying one reply by a principal who is not the
    // session principal.
    const envelope = {
      type: "comment",
      id: "c-1188",
      author: "Raj",
      principalId: "01RAJFOREIGN",
      principalKind: "user",
      anchor: "ship by Q3",
      status: "open",
      replies: [
        {
          id: "r-FOREIGN",
          author: "Raj",
          principalId: "01RAJFOREIGN",
          principalKind: "user",
          timestamp: "2026-10-01T00:00:00.000Z",
          text: "Raj's reply",
        },
      ],
      payload: { text: "can we pull to Q2?" },
    };
    await seedAt("plan.md", `We plan to ship by Q3 this year.\n<!-- @draftmesh${JSON.stringify(envelope)} -->\n`);
    const v0 = lastSeed!.versionId;
    const url = `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers/c-1188`;
    const patch = (body: Record<string, unknown>) =>
      fetch(url, { method: "PATCH", headers: authedHeaders(fixture.ownerToken), body: JSON.stringify(body) });

    // The caller's own reply, stamped with an id and a time by the PATCH.
    const replyRes = await patch({ baseVersionId: v0, addReply: { text: "My first words" } });
    expect(replyRes.status).toBe(200);
    const replied = (await replyRes.json()) as { marker: Annotation; versionId: string };
    const mine = replied.marker.replies[1]!;
    expect(mine.id).toMatch(/^r-/);
    expect(typeof mine.timestamp).toBe("string");

    const editRes = await patch({
      baseVersionId: replied.versionId,
      editReply: { replyId: mine.id, text: "My better words" },
    });
    expect(editRes.status).toBe(200);
    const edited = (await editRes.json()) as { marker: Annotation; versionId: string };
    expect(edited.versionId).not.toBe(replied.versionId);
    expect(edited.marker.replies[1]).toEqual({ ...mine, text: "My better words" });
    expect(getCount("marker.reply_edit")).toBe(1);

    const onDiskBefore = (await readText("plan.md"));
    const forbiddenRes = await patch({
      baseVersionId: edited.versionId,
      editReply: { replyId: "r-FOREIGN", text: "Not mine to change" },
    });
    expect(forbiddenRes.status).toBe(403);
    const forbiddenBody = (await forbiddenRes.json()) as Record<string, unknown>;
    expect(forbiddenBody["code"]).toBe("forbidden");
    expect(forbiddenBody["detail"]).toBe("not_reply_author");
    expect((await readText("plan.md"))).toBe(onDiskBefore);

    const withdrawRes = await patch({ baseVersionId: edited.versionId, withdrawReply: { replyId: "r-FOREIGN" } });
    expect(withdrawRes.status).toBe(403);
  });
});
