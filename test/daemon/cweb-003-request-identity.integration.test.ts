// CWEB-003 — per-request identity on the hosted host: the listener's
// `requestPrincipal` (sessionHeaderPrincipal) must attribute every doc
// operation to the VERIFIED session principal riding the `x-dm-principal-*`
// headers. There is no per-process identity to fall back to (#1407).
//
// Runs the real route dispatch on the hosted test host (#1407 Wave D) over the
// cloud's BackendDocStore on a bare repo — the header → principal → store
// wiring under test here.
//
//   AC1 (parse + invariant): a request that reaches an identity-consuming
//       route WITHOUT the header trio is a 500 server_error — never a
//       fallback to some other identity.
//   AC2 (attribution): marker author fields, approval records, doc-save
//       author stamps, and queryMarkers' assignedTo=me viewer identity all
//       carry the request principal — two sessions attribute DISTINCTLY.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getCount, reset as resetMetrics } from "@draftmesh/platform/obs/metrics";
import { startHostedTestHost, type HostedTestHost } from "./hosted-helpers.js";

/** Bearer + JSON. Every request below names its session explicitly. */
function authedHeaders(token: string): Record<string, string> {
  return { "content-type": "application/json", authorization: `Bearer ${token}` };
}

/**
 * NO session: an EMPTY principal header, so the test host's front-listener
 * stand-in (which fills an ABSENT header with its default caller) leaves the
 * request unattributed — what reaches the listener when the trio is missing.
 */
const NO_SESSION = { "x-dm-principal-id": "" };

// Two verified sessions, as the front listener would forward them.
const ALICE = {
  "x-dm-principal-id": "user_alice",
  "x-dm-principal-email": "alice@example.com",
  "x-dm-principal-org": "org_test",
  "x-dm-principal-display": "Alice Prime",
};
const BOB = {
  "x-dm-principal-id": "user_bob",
  "x-dm-principal-email": "bob@example.com",
  "x-dm-principal-org": "org_test",
  "x-dm-principal-display": "Bob Second",
};

describe("cloud request identity (CWEB-003)", () => {
  let host: HostedTestHost;
  let base: string;
  let fixture: { workspaceId: string; ownerToken: string };

  beforeEach(async () => {
    resetMetrics();
    host = await startHostedTestHost({ maxDocumentBytes: 1_000_000 });
    base = host.base;
    fixture = { workspaceId: await host.createWorkspace(), ownerToken: host.token };
  });

  afterEach(async () => {
    await host.close();
  });

  /** Commit `content` at `name` on the sync ref, as a device push would. */
  async function seedDoc(name: string, content: string): Promise<string> {
    return (await host.seedDoc(fixture.workspaceId, name, content)).versionId;
  }

  function docUrl(path: string): string {
    return `${base}/v1/workspaces/${fixture.workspaceId}/docs/${path}`;
  }

  it("two sessions add markers on the same doc with DISTINCT session attribution", async () => {
    const content = "We plan to ship by Q3 this year and finalize Q4 budget.\n";
    const v0 = await seedDoc("plan.md", content);

    const quoteA = "ship by Q3";
    const resA = await fetch(`${docUrl("plan.md")}/markers`, {
      method: "POST",
      headers: { ...authedHeaders(fixture.ownerToken), ...ALICE },
      body: JSON.stringify({
        baseVersionId: v0,
        type: "comment",
        anchor: { quote: quoteA, spliceByteOffset: content.indexOf(quoteA) + quoteA.length },
        payload: { text: "from alice" },
      }),
    });
    expect(resA.status).toBe(200);
    const bodyA = (await resA.json()) as { marker: { author: string; principalId?: string }; versionId: string };
    expect(bodyA.marker.author).toBe("Alice Prime");
    expect(bodyA.marker.principalId).toBe("user_alice");

    const quoteB = "Q4 budget";
    const resB = await fetch(`${docUrl("plan.md")}/markers`, {
      method: "POST",
      headers: { ...authedHeaders(fixture.ownerToken), ...BOB },
      body: JSON.stringify({
        baseVersionId: bodyA.versionId,
        type: "comment",
        anchor: { quote: quoteB, spliceByteOffset: content.indexOf(quoteB) + quoteB.length },
        payload: { text: "from bob" },
      }),
    });
    expect(resB.status).toBe(200);
    const bodyB = (await resB.json()) as { marker: { author: string; principalId?: string } };
    expect(bodyB.marker.author).toBe("Bob Second");
    expect(bodyB.marker.principalId).toBe("user_bob");
  });

  it("doc save stamps the session principal into version history (resolveAuthorStamp path)", async () => {
    const v0 = await seedDoc("notes.md", "first\n");

    const save = await fetch(docUrl("notes.md"), {
      method: "PUT",
      headers: { ...authedHeaders(fixture.ownerToken), ...ALICE },
      body: JSON.stringify({ content: "first\nsecond\n", baseVersionId: v0 }),
    });
    expect(save.status).toBe(200);

    const history = await fetch(`${docUrl("notes.md")}/history?pageSize=10`, {
      headers: { ...authedHeaders(fixture.ownerToken), ...ALICE },
    });
    expect(history.status).toBe(200);
    const page = (await history.json()) as { items: { principal: string }[] };
    expect(page.items[0]?.principal).toBe("Alice Prime");
  });

  it("approval records carry the session principal", async () => {
    const v0 = await seedDoc("spec.md", "approve me\n");

    const res = await fetch(`${docUrl("spec.md")}/approvals`, {
      method: "POST",
      headers: { ...authedHeaders(fixture.ownerToken), ...BOB },
      body: JSON.stringify({ decision: "approved", baseVersionId: v0 }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { approvals: { author: string | null; principalId?: string }[] };
    const mine = body.approvals.find((a) => a.principalId === "user_bob");
    expect(mine).toBeDefined();
    expect(mine?.author).toBe("Bob Second");
  });

  it('queryMarkers resolves assignedTo="me" per session', async () => {
    const content = "alpha beta gamma\n";
    const v0 = await seedDoc("q.md", content);

    const mkMarker = async (
      session: Record<string, string>,
      quote: string,
      baseVersionId: string,
      assignee: { principalId: string; name: string }
    ): Promise<{ marker: { id: string }; versionId: string }> => {
      const res = await fetch(`${docUrl("q.md")}/markers`, {
        method: "POST",
        headers: { ...authedHeaders(fixture.ownerToken), ...session },
        body: JSON.stringify({
          baseVersionId,
          type: "comment",
          anchor: { quote, spliceByteOffset: content.indexOf(quote) + quote.length },
          payload: { text: `for ${assignee.name}` },
          assignedTo: assignee,
        }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { marker: { id: string }; versionId: string };
    };

    const forAlice = await mkMarker(ALICE, "alpha", v0, { principalId: "user_alice", name: "Alice Prime" });
    const forBob = await mkMarker(ALICE, "beta", forAlice.versionId, { principalId: "user_bob", name: "Bob Second" });

    const queryAs = async (session: Record<string, string>): Promise<string[]> => {
      const res = await fetch(
        `${base}/v1/workspaces/${fixture.workspaceId}/markers?assignedTo=me`,
        { headers: { ...authedHeaders(fixture.ownerToken), ...session } }
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { items: { marker: { id: string } }[] };
      return body.items.map((i) => i.marker.id);
    };

    expect(await queryAs(ALICE)).toEqual([forAlice.marker.id]);
    expect(await queryAs(BOB)).toEqual([forBob.marker.id]);
  });

  it("GET /v1/identity serves the session principal", async () => {
    const res = await fetch(`${base}/v1/identity`, {
      headers: { ...authedHeaders(fixture.ownerToken), ...ALICE },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      principalId: "user_alice",
      displayName: "Alice Prime",
      email: "alice@example.com",
      principalKind: "user",
    });
  });

  it("PUT /v1/identity is feature_unavailable (the IdP owns the identity)", async () => {
    const res = await fetch(`${base}/v1/identity`, {
      method: "PUT",
      headers: { ...authedHeaders(fixture.ownerToken), ...ALICE },
      body: JSON.stringify({ displayName: "New Name" }),
    });
    expect(res.status).toBe(501);
  });

  it("an identity-consuming route WITHOUT the header trio is a 500 invariant violation, never a fallback", async () => {
    const content = "no headers here\n";
    const v0 = await seedDoc("bare.md", content);

    const res = await fetch(`${docUrl("bare.md")}/markers`, {
      method: "POST",
      headers: { ...authedHeaders(fixture.ownerToken), ...NO_SESSION }, // no session principal
      body: JSON.stringify({
        baseVersionId: v0,
        type: "comment",
        anchor: { quote: "no headers", spliceByteOffset: content.indexOf("no headers") + 10 },
        payload: { text: "should not land" },
      }),
    });
    expect(res.status).toBe(500);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("server_error");
    expect(getCount("identity.session_principal.missing")).toBe(1);
    // The throw happened before the store call: nothing was attributed to
    // anyone, and nothing landed.
    expect(await host.readDoc(fixture.workspaceId, "bare.md")).toBe(content);
  });

  it("routes that consume no identity still work without the headers (plain reads unaffected)", async () => {
    await seedDoc("readme.md", "plain read\n");
    const res = await fetch(docUrl("readme.md"), {
      headers: { ...authedHeaders(fixture.ownerToken), ...NO_SESSION },
    });
    expect(res.status).toBe(200);
  });
});
