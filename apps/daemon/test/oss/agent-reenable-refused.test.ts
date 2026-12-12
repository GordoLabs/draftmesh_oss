// PATCH /v1/instance/agents/{id} {disabled:false} on an agent whose token was revoked by
// disabling: refused 409 (reason agent_credential_revoked), and nothing in the body is applied.
import * as http from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { AgentRecord, MemberRecord, MetaStore } from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/open-meta-store";
import type { OssCaller } from "@draftmesh/server/oss/identity";

import { createInstanceAdmin } from "../../src/oss/instance-admin.js";
import { createInstanceRoutes } from "../../src/oss/instance-routes.js";

interface Harness {
  meta: MetaStore;
  base: string;
  server: http.Server;
  owner: MemberRecord;
  agent: AgentRecord;
}

let h: Harness;

beforeEach(async () => {
  const meta = await openSqliteMetaStore(":memory:");
  const owner = await meta.members.create({ email: "owner@example.com", displayName: "Owner", role: "owner", passwordHash: "x" });
  const admin = createInstanceAdmin({ meta, publicOrigin: () => "http://127.0.0.1:4400", providerKind: "builtin" });
  const seeded = await admin.createAgent({ name: "seed-bot", worksFor: owner.id, createdBy: owner.id });
  const routes = createInstanceRoutes({ admin, meta, providerKind: "builtin" });
  const server = http.createServer((req, res) => {
    void (async () => {
      const member = (await meta.members.get(owner.id))!;
      const caller: OssCaller = { kind: "member", via: "session", member, sessionId: "s-test" };
      if (!(await routes(req, res, caller))) {
        req.resume();
        res.writeHead(404);
        res.end();
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  h = { meta, base: `http://127.0.0.1:${port}`, server, owner, agent: seeded.agent };
});

afterEach(async () => {
  await new Promise<void>((resolve) => h.server.close(() => resolve()));
  await h.meta.close();
});

async function patch(body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${h.base}/v1/instance/agents/${h.agent.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function agentRow(): Promise<Record<string, unknown>> {
  const res = await fetch(`${h.base}/v1/instance/agents`);
  const list = ((await res.json()) as { agents: Array<Record<string, unknown>> }).agents;
  return list.find((a) => a["id"] === h.agent.id)!;
}

describe("PATCH /v1/instance/agents/{id} re-enable", () => {
  it("refuses {disabled:false} once disabling revoked the agent's token, and applies nothing", async () => {
    const off = await patch({ disabled: true });
    expect(off.status).toBe(200);
    expect((await h.meta.tokens.list({ agentId: h.agent.id })).every((t) => t.revokedAt !== null)).toBe(true);

    const back = await patch({ disabled: false, name: "renamed-bot" });
    expect(back.status).toBe(409);
    expect(back.body["reason"]).toBe("agent_credential_revoked");
    expect(String(back.body["detail"])).toMatch(/cannot be re-enabled/);

    const row = await agentRow();
    expect(row["disabled"]).toBe(true);
    expect(row["name"]).toBe("seed-bot");
  });

  it("still allows {disabled:false} on an enabled agent (a no-op)", async () => {
    const r = await patch({ disabled: false });
    expect(r.status).toBe(200);
    expect(r.body["agent"]).toMatchObject({ disabled: false });
  });

  it("allows re-enabling a disabled agent that still holds a live token", async () => {
    // Disabled directly in the store (no token revocation): a usable credential remains.
    await h.meta.agents.update(h.agent.id, { disabledAt: Date.now() });
    const r = await patch({ disabled: false });
    expect(r.status).toBe(200);
    expect(r.body["agent"]).toMatchObject({ disabled: false });
  });
});
