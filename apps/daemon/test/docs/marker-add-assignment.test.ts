/**
 * Assignment on the ADD path — POST …/docs/{path}/markers.
 *
 * The agent-task trigger seam (AGENT-008) is gone with agent tasks: an
 * assignment is a pill on the marker and nothing more, so a session caller's
 * assigned marker is written exactly as an unassigned one is, whoever the
 * assignee is. Phase 4: an API token or agent credential is no longer
 * refused an assignment at the route — the workspace policy decorator decides
 * each call — and a sign-off request addressed to an agent (#1170) is
 * accepted. A personal token still never edits or withdraws a reply (#1188).
 *
 * The hosted test host over a real socket (`hosted-helpers`, #1407 Wave D).
 */

import { describe, it, expect, afterEach } from "vitest";
import {
  startHostedTestHost,
  type HostedClient,
  type HostedTestHost,
} from "../../../../test/daemon/hosted-helpers.js";

const daemons: HostedTestHost[] = [];

afterEach(async () => {
  while (daemons.length > 0) {
    const host = daemons.pop();
    await host?.close().catch(() => {});
  }
});

const DOC = ["# Retention policy", "", "The daemon ships first. That is settled.", ""].join("\n");

const AGENT_PRINCIPAL = "01AGENTPRINCIPAL000000000";

async function freshWorkspace() {
  const host = await startHostedTestHost();
  daemons.push(host);
  const wsId = await host.createWorkspace();
  await host.seedDoc(wsId, "retention.md", DOC);
  return {
    call: host.client,
    wsId,
    /** The stored bytes of retention.md (markers included). */
    stored: async () => (await host.readDoc(wsId, "retention.md")) ?? "",
  };
}

function markersPath(wsId: string): string {
  return `/v1/workspaces/${wsId}/docs/retention.md/markers`;
}

const QUOTE = "The daemon ships first.";

function questionBody(assignedTo?: { name: string; principalId?: string }) {
  return {
    type: "question",
    anchor: { quote: QUOTE, spliceByteOffset: DOC.indexOf(QUOTE) + QUOTE.length },
    payload: { prompt: "Really first?" },
    ...(assignedTo !== undefined ? { assignedTo } : {}),
  };
}

/** The route needs the document's current versionId to pass the write gate. */
async function currentVersion(
  call: HostedClient,
  wsId: string
): Promise<string> {
  const res = await call("GET", `/v1/workspaces/${wsId}/docs/retention.md`);
  const body = (await res.json()) as { versionId: string };
  return body.versionId;
}

describe("POST …/docs/{path}/markers with an assignee", () => {
  it("accepts a marker assigned to an agent principal, and writes it", async () => {
    const { call, wsId, stored } = await freshWorkspace();
    const baseVersionId = await currentVersion(call, wsId);
    const res = await call("POST", markersPath(wsId), {
      ...questionBody({ name: "Aria", principalId: AGENT_PRINCIPAL }),
      baseVersionId,
    });
    expect(res.status).toBe(200);
    const { marker } = (await res.json()) as { marker: { assignedTo?: { name: string } } };
    expect(marker.assignedTo?.name).toBe("Aria");
    expect(await stored()).toContain("@draftmesh");
  });

  it("accepts a marker assigned to a human principal", async () => {
    const { call, wsId } = await freshWorkspace();
    const baseVersionId = await currentVersion(call, wsId);
    const res = await call("POST", markersPath(wsId), {
      ...questionBody({ name: "Dana", principalId: "01HUMANPRINCIPAL00000000" }),
      baseVersionId,
    });
    expect(res.status).toBe(200);
    const { marker } = (await res.json()) as { marker: { assignedTo?: { name: string } } };
    expect(marker.assignedTo?.name).toBe("Dana");
  });

  it("accepts an unassigned marker and a name-only assignee", async () => {
    const { call, wsId } = await freshWorkspace();
    let baseVersionId = await currentVersion(call, wsId);
    expect((await call("POST", markersPath(wsId), { ...questionBody(), baseVersionId })).status).toBe(200);
    baseVersionId = await currentVersion(call, wsId);
    expect(
      (await call("POST", markersPath(wsId), { ...questionBody({ name: "Aria" }), baseVersionId })).status
    ).toBe(200);
  });
});

const encode = (value: object): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
/** A personal API token's trusted context, as the front listener forwards it. */
const TOKEN_HEADERS = {
  "x-dm-api-token": encode({ id: "s1", name: "Laptop", workspaceId: null, capability: "edit" }),
};
/** A registered agent's trusted context. */
const AGENT_HEADERS = {
  "x-dm-api-agent": encode({ token: "dm_agt_secret", principalId: "user_hosted_test", name: "Release Bot" }),
};

describe("Phase 4: assignment from a token or agent reaches the store", () => {
  it.each([
    ["a personal API token", TOKEN_HEADERS],
    ["a registered agent", AGENT_HEADERS],
  ])("%s may add an assigned marker", async (_label, headers) => {
    const { call, wsId } = await freshWorkspace();
    const baseVersionId = await currentVersion(call, wsId);
    const res = await call(
      "POST",
      markersPath(wsId),
      { ...questionBody({ name: "Dana", principalId: "01HUMANPRINCIPAL00000000" }), baseVersionId },
      { headers }
    );
    expect(res.status).toBe(200);
    const { marker } = (await res.json()) as { marker: { assignedTo?: { name: string } } };
    expect(marker.assignedTo?.name).toBe("Dana");
  });

  it.each([
    ["a personal API token", TOKEN_HEADERS],
    ["a registered agent", AGENT_HEADERS],
  ])("%s may reassign an open marker", async (_label, headers) => {
    const { call, wsId } = await freshWorkspace();
    let baseVersionId = await currentVersion(call, wsId);
    const added = await call("POST", markersPath(wsId), { ...questionBody(), baseVersionId });
    expect(added.status).toBe(200);
    const { marker } = (await added.json()) as { marker: { id: string } };
    baseVersionId = await currentVersion(call, wsId);
    const res = await call(
      "PATCH",
      `${markersPath(wsId)}/${marker.id}`,
      { baseVersionId, assignedTo: { name: "Aria", principalId: AGENT_PRINCIPAL } },
      { headers }
    );
    expect(res.status).toBe(200);
  });

  it("#1188 is kept: a personal token still may not withdraw a reply", async () => {
    const { call, wsId } = await freshWorkspace();
    const baseVersionId = await currentVersion(call, wsId);
    const res = await call(
      "PATCH",
      `${markersPath(wsId)}/m1`,
      { baseVersionId, withdrawReply: { replyId: "r1" } },
      { headers: TOKEN_HEADERS }
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "forbidden", reason: "api_token_not_permitted" });
  });
});

describe("#1170 inverted: a sign-off request addressed to an agent", () => {
  it("is accepted and written", async () => {
    const { call, wsId, stored } = await freshWorkspace();
    const baseVersionId = await currentVersion(call, wsId);
    const res = await call("POST", markersPath(wsId), {
      type: "approval_request",
      anchor: { quote: QUOTE, spliceByteOffset: DOC.indexOf(QUOTE) + QUOTE.length },
      payload: { request: "Sign off on the ship order?" },
      assignedTo: { name: "Release Bot", principalId: AGENT_PRINCIPAL },
      baseVersionId,
    });
    expect(res.status).toBe(200);
    const { marker } = (await res.json()) as { marker: { type: string; assignedTo?: { principalId?: string } } };
    expect(marker.type).toBe("approval_request");
    expect(marker.assignedTo?.principalId).toBe(AGENT_PRINCIPAL);
    expect(await stored()).toContain("approval_request");
  });
});
