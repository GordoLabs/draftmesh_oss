/**
 * IDENT-002 integration tests: resolveAuthorStamp wired into marker/reply write paths.
 *
 * Verifies that:
 *  1. A comment posted without an author is attributed to the resolved session principal.
 *  2. The version commit for that write carries the same principal name.
 *  3. A comment posted with author:"research-agent" + principalKind:"agent" is NOT taken at its
 *     word: the hosted host vouches the author (`vouchedAuthorFields` strips body-supplied
 *     author fields), so the marker and the commit carry the session principal.
 *  4. A reply posted without an author is attributed to the resolved session principal (NOT null);
 *     AND the version-history principal for that commit also equals the resolved displayName (B8).
 *  5. An invalid principalKind in the request body is rejected with 400.
 *  6. (B8) A reply posted with author:"research-agent" + principalKind:"agent" is likewise
 *     stamped with the session principal, in the reply and in the reply commit.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Annotation } from "@draftmesh/contracts";
import { startHostedTestHost, type HostedClient, type HostedTestHost } from "./hosted-helpers.js";

interface HistoryItem {
  versionId: string;
  when: string;
  whatChanged: string;
  principal: string;
}

interface HistoryPage {
  items: HistoryItem[];
  hasMore: boolean;
  nextCursor: string | null;
}

// ---------------------------------------------------------------------------
// Shared daemon + workspace for the suite
// ---------------------------------------------------------------------------

let host: HostedTestHost;
let client: HostedClient;
let wsId: string;

// Resolved principal fields captured once in beforeAll
let resolvedDisplayName: string;
let resolvedPrincipalId: string;

beforeAll(async () => {
  host = await startHostedTestHost();
  client = host.client;

  // Capture the resolved principal so each test can compare against it.
  const identRes = await client("GET", "/v1/identity");
  expect(identRes.status).toBe(200);
  const identBody = await identRes.json() as Record<string, unknown>;
  resolvedDisplayName = identBody["displayName"] as string;
  resolvedPrincipalId = identBody["principalId"] as string;
  expect(resolvedDisplayName.length).toBeGreaterThan(0);
  expect(resolvedDisplayName).not.toBe("Unknown");
  expect(resolvedPrincipalId.length).toBeGreaterThan(0);

  // One workspace shared across scenarios.
  wsId = await host.createWorkspace("Identity stamp");
}, 60_000);

afterEach(async () => {
  // Nothing to tear down per-test; the shared host lives until afterAll.
});

afterAll(async () => {
  await host.close();
});

// ---------------------------------------------------------------------------
// Helper: write a fresh document and return its current versionId
// ---------------------------------------------------------------------------
async function seedDoc(docPath: string, content: string): Promise<string> {
  return (await host.seedDoc(wsId, docPath, content)).versionId;
}

// ---------------------------------------------------------------------------
// Helper: GET the latest history entry's principal for a given doc
// ---------------------------------------------------------------------------
async function latestHistoryPrincipal(docPath: string): Promise<string> {
  const encoded = encodeURIComponent(docPath);
  const res = await client("GET", `/v1/workspaces/${wsId}/docs/${encoded}/history?pageSize=1`);
  expect(res.status).toBe(200);
  const page = await res.json() as HistoryPage;
  expect(page.items.length).toBeGreaterThan(0);
  return page.items[0]!.principal;
}

// ---------------------------------------------------------------------------
// Scenario 1 + 2: POST comment with NO author → session principal stamped;
//                  and the version commit principal === marker author.
// ---------------------------------------------------------------------------

describe("Scenario 1+2: comment with no author is attributed to session principal", () => {
  it("marker.author === resolved displayName; marker.principalId === resolved principalId; marker.principalKind === 'user'; NOT null NOT 'Unknown'", async () => {
    const docPath = `s1-no-author-${Date.now()}.md`;
    const content = "Plan text for scenario one.\n";
    const baseVersionId = await seedDoc(docPath, content);

    const anchorQuote = "Plan text";
    const spliceByteOffset = content.indexOf(anchorQuote) + anchorQuote.length;

    const res = await client("POST", `/v1/workspaces/${wsId}/docs/${docPath}/markers`, {
      baseVersionId,
      type: "comment",
      anchor: { quote: anchorQuote, spliceByteOffset },
      payload: { text: "Needs dates." },
      // NO author field supplied
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { marker: Annotation; versionId: string };

    // Author must equal the resolved session displayName (never null, never "Unknown")
    expect(body.marker.author).toBe(resolvedDisplayName);
    expect(body.marker.author).not.toBeNull();
    expect(body.marker.author).not.toBe("Unknown");

    // principalId and principalKind must reflect the session user
    expect(body.marker.principalId).toBe(resolvedPrincipalId);
    expect(body.marker.principalKind).toBe("user");
  });

  it("version history principal === resolved displayName (same op)", async () => {
    const docPath = `s2-history-${Date.now()}.md`;
    const content = "Scenario two history check.\n";
    const baseVersionId = await seedDoc(docPath, content);

    const anchorQuote = "history check";
    const spliceByteOffset = content.indexOf(anchorQuote) + anchorQuote.length;

    const res = await client("POST", `/v1/workspaces/${wsId}/docs/${docPath}/markers`, {
      baseVersionId,
      type: "comment",
      anchor: { quote: anchorQuote, spliceByteOffset },
      payload: { text: "Verify commit author." },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { marker: Annotation; versionId: string };

    // The commit author name for this version must equal the marker author
    const histPrincipal = await latestHistoryPrincipal(docPath);
    expect(histPrincipal).toBe(body.marker.author);
    expect(histPrincipal).toBe(resolvedDisplayName);
  });
});

// ---------------------------------------------------------------------------
// Scenario 3: POST comment with author:"research-agent" + principalKind:"agent"
//             → the body claim is ignored; the session principal is stamped.
// ---------------------------------------------------------------------------

describe("Scenario 3: a body-supplied agent author on a comment is not vouched", () => {
  it("marker.author === resolved displayName; marker.principalKind === 'user'; history principal === resolved displayName", async () => {
    const docPath = `s3-agent-${Date.now()}.md`;
    const content = "Agent annotation scenario.\n";
    const baseVersionId = await seedDoc(docPath, content);

    const anchorQuote = "Agent annotation";
    const spliceByteOffset = content.indexOf(anchorQuote) + anchorQuote.length;

    const res = await client("POST", `/v1/workspaces/${wsId}/docs/${docPath}/markers`, {
      baseVersionId,
      type: "comment",
      anchor: { quote: anchorQuote, spliceByteOffset },
      payload: { text: "Agent-authored comment." },
      author: "research-agent",
      principalKind: "agent",
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { marker: Annotation; versionId: string };

    // The host vouches the author: the body's claim never reaches the stamp.
    expect(body.marker.author).toBe(resolvedDisplayName);
    expect(body.marker.principalId).toBe(resolvedPrincipalId);
    expect(body.marker.principalKind).toBe("user");

    // The version commit carries the session principal too
    const histPrincipal = await latestHistoryPrincipal(docPath);
    expect(histPrincipal).toBe(resolvedDisplayName);
  });
});

// ---------------------------------------------------------------------------
// Scenario 4: PATCH addReply with NO author → reply attributed to session principal;
//             AND the reply commit's history principal also equals the session displayName (B8).
// ---------------------------------------------------------------------------

describe("Scenario 4: reply with no author is attributed to session principal", () => {
  it("reply.author === resolved displayName; reply.principalKind === 'user'; NOT null; history principal === resolvedDisplayName", async () => {
    const docPath = `s4-reply-${Date.now()}.md`;
    const content = "Reply attribution scenario.\n";
    const baseVersionId = await seedDoc(docPath, content);

    // First, add a comment
    const anchorQuote = "Reply attribution";
    const spliceByteOffset = content.indexOf(anchorQuote) + anchorQuote.length;

    const addRes = await client("POST", `/v1/workspaces/${wsId}/docs/${docPath}/markers`, {
      baseVersionId,
      type: "comment",
      anchor: { quote: anchorQuote, spliceByteOffset },
      payload: { text: "Original comment." },
    });
    expect(addRes.status).toBe(200);
    const addBody = await addRes.json() as { marker: Annotation; versionId: string };
    const markerId = addBody.marker.id;
    const v1 = addBody.versionId;

    // Now PATCH with addReply, no author supplied
    const patchRes = await client("PATCH", `/v1/workspaces/${wsId}/docs/${docPath}/markers/${markerId}`, {
      baseVersionId: v1,
      addReply: { text: "Reply without author." },
      // NO author in addReply
    });
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json() as { marker: Annotation; versionId: string };

    expect(patchBody.marker.replies).toHaveLength(1);
    const reply = patchBody.marker.replies[0]!;

    // Reply must be attributed to the session principal (not null)
    expect(reply.author).toBe(resolvedDisplayName);
    expect(reply.author).not.toBeNull();
    expect(reply.principalKind).toBe("user");

    // B8: the version-history principal for this reply commit must also equal the resolved
    // session displayName, proving the reply commit author == the actor (not null or "Unknown").
    const histPrincipal = await latestHistoryPrincipal(docPath);
    expect(histPrincipal).toBe(resolvedDisplayName);
  });
});

// ---------------------------------------------------------------------------
// Scenario 5: (edge) POST with invalid principalKind → 400
// ---------------------------------------------------------------------------

describe("Scenario 5: invalid principalKind in POST body → 400", () => {
  it("POST with principalKind:'banana' returns 400 bad_request", async () => {
    const docPath = `s5-invalid-kind-${Date.now()}.md`;
    const content = "Invalid kind scenario.\n";
    const baseVersionId = await seedDoc(docPath, content);

    const res = await client("POST", `/v1/workspaces/${wsId}/docs/${docPath}/markers`, {
      baseVersionId,
      type: "comment",
      anchor: { quote: "kind scenario", spliceByteOffset: 9 },
      payload: { text: "should be rejected" },
      author: "some-agent",
      principalKind: "banana", // not a valid PrincipalKind
    });

    expect(res.status).toBe(400);
    const body = await res.json() as Record<string, unknown>;
    expect(body["code"]).toBe("bad_request");
  });
});

// ---------------------------------------------------------------------------
// Scenario 6 (B8): PATCH addReply with author:"research-agent" + principalKind:"agent"
//                   → the body claim is ignored; reply and commit carry the session principal.
// ---------------------------------------------------------------------------

describe("Scenario 6 (B8): a body-supplied agent author on a reply is not vouched", () => {
  it("reply.author === resolved displayName; reply.principalKind === 'user'; history principal === resolved displayName", async () => {
    const docPath = `s6-agent-reply-${Date.now()}.md`;
    const content = "Agent reply attribution test.\n";
    const baseVersionId = await seedDoc(docPath, content);

    // Seed a comment to reply to
    const anchorQuote = "Agent reply";
    const spliceByteOffset = content.indexOf(anchorQuote) + anchorQuote.length;

    const addRes = await client("POST", `/v1/workspaces/${wsId}/docs/${docPath}/markers`, {
      baseVersionId,
      type: "comment",
      anchor: { quote: anchorQuote, spliceByteOffset },
      payload: { text: "Parent comment for agent reply test." },
    });
    expect(addRes.status).toBe(200);
    const addBody = await addRes.json() as { marker: Annotation; versionId: string };
    const markerId = addBody.marker.id;
    const v1 = addBody.versionId;

    // PATCH with addReply specifying author + principalKind:"agent"
    const patchRes = await client("PATCH", `/v1/workspaces/${wsId}/docs/${docPath}/markers/${markerId}`, {
      baseVersionId: v1,
      addReply: {
        text: "Agent-authored reply.",
        author: "research-agent",
        principalKind: "agent",
      },
    });
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json() as { marker: Annotation; versionId: string };

    // The PATCH response returns the updated marker; check the reply is persisted verbatim.
    expect(patchBody.marker.replies).toHaveLength(1);
    const persistedReply = patchBody.marker.replies[0]!;

    // The host vouches the author: the session principal, never the body's claim
    expect(persistedReply.author).toBe(resolvedDisplayName);
    expect(persistedReply.principalKind).toBe("user");

    // The version-history principal for the reply commit is the session principal
    const histPrincipal = await latestHistoryPrincipal(docPath);
    expect(histPrincipal).toBe(resolvedDisplayName);
  });
});
