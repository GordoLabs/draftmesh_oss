// Sign-off approvals over the real /v1 routes, against the hosted test host
// (#1407 Wave D): a BackendDocStore over a bare repo, the cloud's
// session-header principal, no Postgres. Content lands as sync-ref commits.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { contentHash } from "@draftmesh/engine/docs/content-hash";
import type { Annotation, ApprovalPayload } from "@draftmesh/contracts";
import { startHostedTestHost, type HostedTestHost } from "./hosted-helpers.js";

/** Bearer + JSON; the host's front-listener stand-in adds the default session principal. */
function authedHeaders(token: string): Record<string, string> {
  return { "content-type": "application/json", authorization: `Bearer ${token}` };
}

type ApprovalResponse = { versionId: string; markerId: string; markerPrincipalId: string; approvals: Annotation[]; contentHash: string };
type DocReadResponse = { content: string; markers: Annotation[]; versionId: string; contentHash: string; degradedCount: number };

function approvalsUrl(base: string, ws: string): string {
  return `${base}/v1/workspaces/${ws}/docs/plan.md/approvals`;
}
function docUrl(base: string, ws: string): string {
  return `${base}/v1/workspaces/${ws}/docs/plan.md`;
}

describe("approvals integration (feat-2026-07-16-signoff)", () => {
  let host: HostedTestHost;
  let base: string;
  let fixture: { workspaceId: string; principalId: string; ownerToken: string };

  beforeEach(async () => {
    host = await startHostedTestHost({ maxDocumentBytes: 1_000_000 });
    base = host.base;
    fixture = {
      workspaceId: await host.createWorkspace(),
      principalId: host.principal.principalId,
      ownerToken: host.token,
    };
  });

  afterEach(async () => {
    await host.close();
  });

  /** Commit `content` at `path` on the sync ref, as a device push would. */
  async function seedDoc(content: string, path = "plan.md"): Promise<string> {
    return (await host.seedDoc(fixture.workspaceId, path, content)).versionId;
  }

  /** The stored bytes at `path` (markers included). */
  async function stored(path = "plan.md"): Promise<string> {
    return (await host.readDoc(fixture.workspaceId, path)) ?? "";
  }

  async function postApproval(baseUrl: string, ws: string, body: unknown): Promise<Response> {
    return fetch(approvalsUrl(baseUrl, ws), {
      method: "POST",
      headers: authedHeaders(fixture.ownerToken),
      body: JSON.stringify(body),
    });
  }

  it("AC1: approve records a hash-pinned, principal-stamped marker; GET returns it with contentHash", async () => {
    const seed = "The plan.\n\nShip it.\n";
    const v0 = await seedDoc(seed);
    const res = await postApproval(base, fixture.workspaceId, { decision: "approved", baseVersionId: v0, note: "LGTM" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ApprovalResponse;
    expect(body.contentHash).toBe(contentHash(seed));
    expect(body.approvals).toHaveLength(1);
    const a = body.approvals[0]!;
    expect(body.markerId).toBe(a.id);
    expect(body.markerPrincipalId).toBe(a.principalId);
    expect(a.type).toBe("approval");
    expect(a.author).toBeTruthy();          // AC7: never null-authored
    expect(a.principalId).toBeTruthy();     // AC7: stable principalId
    const p = a.payload as ApprovalPayload;
    expect(p.decision).toBe("approved");
    expect(p.contentHash).toBe(contentHash(seed));
    expect(p.versionId).toBe(v0);           // audit-only pin of what she looked at
    expect(p.note).toBe("LGTM");

    // Marker is IN THE FILE (D1: portability)
    const fileContent = await stored();
    expect(fileContent).toContain('"type":"approval"');

    // GET doc response carries approvals + current contentHash
    const read = await fetch(docUrl(base, fixture.workspaceId), { headers: authedHeaders(fixture.ownerToken) });
    expect(read.status).toBe(200);
    const readBody = (await read.json()) as DocReadResponse;
    expect(readBody.contentHash).toBe(contentHash(seed));
    expect(readBody.markers.some((m) => m.type === "approval")).toBe(true);
  });

  it("AC2 (REGRESSION — born-stale): the approval write moves HEAD but NOT the content hash", async () => {
    const seed = "The plan.\n";
    const v0 = await seedDoc(seed);
    const res = await postApproval(base, fixture.workspaceId, { decision: "approved", baseVersionId: v0 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ApprovalResponse;
    expect(body.versionId).not.toBe(v0); // HEAD moved

    const read = await fetch(docUrl(base, fixture.workspaceId), { headers: authedHeaders(fixture.ownerToken) });
    const readBody = (await read.json()) as DocReadResponse;
    const pinned = (readBody.markers.find((m) => m.type === "approval")!.payload as ApprovalPayload).contentHash;
    expect(readBody.contentHash).toBe(pinned); // current, not stale
  });

  it("AC2 EOF edge: doc with NO final newline still hashes stable across the approval write", async () => {
    const seed = "The plan.\nno final newline";
    const v0 = await seedDoc(seed);
    const res = await postApproval(base, fixture.workspaceId, { decision: "approved", baseVersionId: v0 });
    expect(res.status).toBe(200);
    const read = await fetch(docUrl(base, fixture.workspaceId), { headers: authedHeaders(fixture.ownerToken) });
    const readBody = (await read.json()) as DocReadResponse;
    expect(readBody.contentHash).toBe(contentHash(seed));
  });

  it("AC3: a comment marker added after approval does not move the content hash", async () => {
    const seed = "We plan to ship by Q3 this year.\n";
    const v0 = await seedDoc(seed);
    const approveRes = await postApproval(base, fixture.workspaceId, { decision: "approved", baseVersionId: v0 });
    const v1 = ((await approveRes.json()) as ApprovalResponse).versionId;

    const quote = "ship by Q3";
    const commentRes = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers`, {
      method: "POST",
      headers: authedHeaders(fixture.ownerToken),
      body: JSON.stringify({
        baseVersionId: v1,
        type: "comment",
        anchor: { quote, spliceByteOffset: seed.indexOf(quote) + quote.length },
        payload: { text: "nice" },
      }),
    });
    expect(commentRes.status).toBe(200);

    const read = await fetch(docUrl(base, fixture.workspaceId), { headers: authedHeaders(fixture.ownerToken) });
    const readBody = (await read.json()) as DocReadResponse;
    const pinned = (readBody.markers.find((m) => m.type === "approval")!.payload as ApprovalPayload).contentHash;
    expect(readBody.contentHash).toBe(pinned); // still current
  });

  it("AC4: a prose edit moves the hash; the approval record survives and still names its version", async () => {
    const seed = "The plan.\n";
    const v0 = await seedDoc(seed);
    const approveRes = await postApproval(base, fixture.workspaceId, { decision: "approved", baseVersionId: v0 });
    const v1 = ((await approveRes.json()) as ApprovalResponse).versionId;

    // Prose edit via the write endpoint (PUT doc) — read current file, change prose, keep marker.
    const current = await stored();
    const edited = current.replace("The plan.", "The revised plan.");
    const putRes = await fetch(docUrl(base, fixture.workspaceId), {
      method: "PUT",
      headers: authedHeaders(fixture.ownerToken),
      body: JSON.stringify({ content: edited, baseVersionId: v1 }),
    });
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as { versionId: string; contentHash: string };
    expect(putBody.contentHash).toBe(contentHash(edited)); // write response carries the new hash (AC4 live gap)

    const read = await fetch(docUrl(base, fixture.workspaceId), { headers: authedHeaders(fixture.ownerToken) });
    const readBody = (await read.json()) as DocReadResponse;
    const approval = readBody.markers.find((m) => m.type === "approval");
    expect(approval).toBeDefined(); // record kept (D3)
    const p = approval!.payload as ApprovalPayload;
    expect(readBody.contentHash).not.toBe(p.contentHash); // stale now
    expect(p.versionId).toBe(v0); // still names the version she approved
  });

  it("AC5: latest wins — a change of mind patches the SAME principal's marker in place", async () => {
    const seed = "The plan.\n";
    const v0 = await seedDoc(seed);
    const first = await postApproval(base, fixture.workspaceId, { decision: "approved", baseVersionId: v0 });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as ApprovalResponse;
    const v1 = firstBody.versionId;
    const second = await postApproval(base, fixture.workspaceId, { decision: "changes_requested", baseVersionId: v1 });
    expect(second.status).toBe(200);
    const body = (await second.json()) as ApprovalResponse;

    expect(body.approvals).toHaveLength(1); // exactly one approval marker for her
    expect(body.markerId).toBe(firstBody.markerId);
    expect(body.markerId).toBe(body.approvals[0]!.id);
    expect((body.approvals[0]!.payload as ApprovalPayload).decision).toBe("changes_requested");

    const fileContent = await stored();
    expect(fileContent.split('"type":"approval"').length - 1).toBe(1);
    // AC2 still holds across the patch:
    expect(contentHash(fileContent)).toBe(contentHash(seed));
  });

  it("AC5 EOF regression: change of mind on a glued (no-final-newline) approval doesn't drift the hash", async () => {
    // Reviewer repro (final-review finding, Issue 1): a glued approval (no
    // final newline) followed by an own-line marker leaves a stray "\n"
    // behind on removal unless the removal path mirrors contentHash's strip
    // rule — a marker-only change must never move the content hash (D2).
    const seed = "The plan.\nno final newline";
    const v0 = await seedDoc(seed);
    const first = await postApproval(base, fixture.workspaceId, { decision: "approved", baseVersionId: v0 });
    expect(first.status).toBe(200);
    const v1 = ((await first.json()) as ApprovalResponse).versionId;

    // Own-line comment marker appended after the glued approval — addMarker's
    // needsLeadingNewline inserts "\n" right after the glued marker.
    const afterApprove = await stored();
    const commentRes = await fetch(`${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers`, {
      method: "POST",
      headers: authedHeaders(fixture.ownerToken),
      body: JSON.stringify({
        baseVersionId: v1,
        type: "comment",
        anchor: { quote: "", spliceByteOffset: afterApprove.length },
        payload: { text: "note" },
      }),
    });
    expect(commentRes.status).toBe(200);
    const v2 = ((await commentRes.json()) as { versionId: string }).versionId;

    // Change of mind: this principal's approval marker is removed and re-added.
    const second = await postApproval(base, fixture.workspaceId, { decision: "changes_requested", baseVersionId: v2 });
    expect(second.status).toBe(200);
    const body = (await second.json()) as ApprovalResponse;

    const fileContent = await stored();
    // The prose hash must be unchanged from the original seed — no stray
    // newline leaked into prose by the marker removal.
    expect(contentHash(fileContent)).toBe(contentHash(seed));
    // The new decision must NOT be born-stale.
    expect(body.contentHash).toBe(contentHash(fileContent));
    const pinned = (body.approvals[0]!.payload as ApprovalPayload).contentHash;
    expect(pinned).toBe(contentHash(fileContent));
  });

  it("AC7: a wire-supplied author is ignored — the stamped session principal wins", async () => {
    const seed = "The plan.\n";
    const v0 = await seedDoc(seed);
    const res = await postApproval(base, fixture.workspaceId, {
      decision: "approved",
      baseVersionId: v0,
      author: "Forged Name",
      principalId: "forged-id",
      principalKind: "agent",
    });
    expect(res.status).toBe(200);
    const a = ((await res.json()) as ApprovalResponse).approvals[0]!;
    expect(a.author).not.toBe("Forged Name");
    expect(a.author).toBeTruthy();
    expect(a.principalId).not.toBe("forged-id");
    expect(a.principalId).toBeTruthy();
  });

  it("412: stale base with CHANGED doc bytes is refused (daemon side of AC9)", async () => {
    const seed = "The plan.\n";
    const v0 = await seedDoc(seed);
    // Prose edit advances the doc past v0
    await seedDoc("The revised plan.\n");

    const res = await postApproval(base, fixture.workspaceId, { decision: "approved", baseVersionId: v0 });
    expect(res.status).toBe(412);
    // Nothing was recorded
    const fileContent = await stored();
    expect(fileContent).not.toContain('"type":"approval"');
  });

  it("stale base with UNCHANGED doc bytes succeeds (per-doc gate — daemon side of AC8)", async () => {
    const seed = "The plan.\n";
    const v0 = await seedDoc(seed);
    // Another doc's capture advances workspace HEAD; plan.md's bytes are unchanged.
    await seedDoc("Other doc.\n", "other.md");

    const res = await postApproval(base, fixture.workspaceId, { decision: "approved", baseVersionId: v0 });
    expect(res.status).toBe(200);
  });

  it("AC10: a malformed approval marker degrades — no approval reported, doc intact", async () => {
    const seed = 'Prose.\n<!-- @draftmesh{ "type":"approval", "id":"a-x", "payload":{ "decision":"approved" } } -->\n';
    await seedDoc(seed);
    const read = await fetch(docUrl(base, fixture.workspaceId), { headers: authedHeaders(fixture.ownerToken) });
    expect(read.status).toBe(200);
    const readBody = (await read.json()) as DocReadResponse;
    expect(readBody.markers.filter((m) => m.type === "approval")).toHaveLength(0);
    expect(readBody.degradedCount).toBe(1);
    expect(readBody.content).toBe(seed);
  });

  it("400 on a bad body", async () => {
    const v0 = await seedDoc("The plan.\n");
    void v0;
    const res = await postApproval(base, fixture.workspaceId, { decision: "maybe", baseVersionId: "x" });
    expect(res.status).toBe(400);
  });

  // -------------------------------------------------------------------------
  // What a marker PATCH may do to the two sign-off types, over the real route.
  //
  // These exist because the gates missed the rules entirely: nothing called
  // the PATCH path on an `approval` or an `approval_request`, so an immutable
  // decision record was freely mutable and every request patch quietly moved
  // the document's content hash.
  // -------------------------------------------------------------------------

  function markerPatchUrl(markerId: string): string {
    return `${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers/${markerId}`;
  }

  async function patchMarker(markerId: string, body: unknown): Promise<Response> {
    return fetch(markerPatchUrl(markerId), {
      method: "PATCH",
      headers: authedHeaders(fixture.ownerToken),
      body: JSON.stringify(body),
    });
  }

  async function postRequest(baseVersionId: string, assignedTo: unknown): Promise<Response> {
    return fetch(`${base}/v1/workspaces/${fixture.workspaceId}/docs/plan.md/markers`, {
      method: "POST",
      headers: authedHeaders(fixture.ownerToken),
      body: JSON.stringify({
        baseVersionId,
        type: "approval_request",
        anchor: { quote: "", spliceByteOffset: 0 },
        payload: { note: "please sign off" },
        assignedTo,
      }),
    });
  }

  async function readDoc(): Promise<DocReadResponse> {
    const res = await fetch(docUrl(base, fixture.workspaceId), {
      headers: authedHeaders(fixture.ownerToken),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as DocReadResponse;
  }

  it("PATCH on an approval marker is 400 — a decision record mutates only through POST /approvals", async () => {
    const seed = "The plan.\n";
    const v0 = await seedDoc(seed);
    const approveRes = await postApproval(base, fixture.workspaceId, {
      decision: "approved",
      baseVersionId: v0,
    });
    expect(approveRes.status).toBe(200);
    const approved = (await approveRes.json()) as ApprovalResponse;
    const marker = approved.approvals[0]!;

    const res = await patchMarker(marker.id, { baseVersionId: approved.versionId, status: "resolved" });
    expect(res.status).toBe(400);
    const err = (await res.json()) as { code: string; detail?: string };
    expect(err.code).toBe("bad_request");
    // The bare code is shared by half a dozen refusals on this route; the
    // detail is what tells the caller which rule they hit.
    expect(err.detail).toContain("approval");
    expect(err.detail).toContain("POST /approvals");

    // Nothing was written: the decision still reads back as it was recorded.
    const after = await readDoc();
    const still = after.markers.find((m) => m.id === marker.id);
    expect(still).toBeDefined();
    expect((still!.payload as ApprovalPayload).decision).toBe("approved");
    expect(after.contentHash).toBe(contentHash(seed));
  });

  it("PATCH of an approval_request's payload is 400 — the pin is server-stamped", async () => {
    const seed = "The plan.\n";
    const v0 = await seedDoc(seed);
    const created = await postRequest(v0, { principalId: fixture.principalId, name: "Reviewer" });
    expect(created.status).toBe(200);
    const request = (await created.json()) as { marker: Annotation; versionId: string };

    const res = await patchMarker(request.marker.id, {
      baseVersionId: request.versionId,
      payload: { contentHash: "sha256:forged", note: "re-pinned" },
    });
    expect(res.status).toBe(400);
    const err = (await res.json()) as { code: string; detail?: string };
    expect(err.code).toBe("bad_request");
    expect(err.detail).toContain("payload");

    const after = await readDoc();
    const still = after.markers.find((m) => m.id === request.marker.id)!;
    expect((still.payload as { contentHash?: string }).contentHash).toBe(contentHash(seed));
  });

  it("PATCH of an approval_request's status is 200 and leaves the contentHash exactly where it was", async () => {
    const seed = "The plan.\n";
    const v0 = await seedDoc(seed);
    const created = await postRequest(v0, { principalId: fixture.principalId, name: "Reviewer" });
    expect(created.status).toBe(200);
    const request = (await created.json()) as { marker: Annotation; versionId: string };

    const before = await readDoc();
    expect(before.contentHash).toBe(contentHash(seed));

    const res = await patchMarker(request.marker.id, {
      baseVersionId: request.versionId,
      status: "resolved",
    });
    expect(res.status).toBe(200);
    const patched = (await res.json()) as { marker: Annotation; versionId: string };
    expect(patched.marker.status).toBe("resolved");
    expect(patched.versionId).not.toBe(request.versionId); // HEAD moved…

    const after = await readDoc();
    // …but the prose did not. This is the whole point: the request's own pin,
    // and every approval pinned to the same prose, must still be current.
    expect(after.contentHash).toBe(before.contentHash);
    expect(after.markers.find((m) => m.id === request.marker.id)!.status).toBe("resolved");
    // Down to the bytes on disk — the padding-newline defect showed up here.
    const fileContent = await stored();
    expect(fileContent.replace(/<!-- @draftmesh.*?-->\n?/g, "")).toBe(seed);
  });

  // AC6 (multiple reviewers) cannot be exercised over HTTP with a single local
  // principal — the daemon always stamps deps.identity.current(), so a single
  // HTTP-level test suite can only ever produce approvals from ONE principal.
  // Multi-reviewer coexistence is covered at the unit/component level (Task 8's
  // mixed-reviewers header test) and at the file-format level (two approval
  // markers with different principalIds parse independently — covered
  // implicitly by Task 1's contracts round-trip tests).
});
