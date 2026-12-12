import { describe, expect, it, vi } from "vitest";
import type { DaemonRequest } from "../src/connection/connection-store";
import { createAgent, createToken, listAgents, listTokens, revokeToken, updateAgent } from "../src/settings/agents-api";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const agent = { id: "a1", name: "Bot", role: "collaborator", worksFor: null, createdBy: "m1", createdAt: 5, disabled: false, disabledAt: null };
const token = {
  id: "t1",
  kind: "pat",
  prefix: "dm_abc",
  name: "cli",
  memberId: "m1",
  agentId: null,
  createdBy: "m1",
  createdAt: 7,
  expiresAt: null,
  lastUsedAt: null,
  revokedAt: null,
};
const CMD = "claude mcp add --transport http draftmesh http://localhost:4000/mcp --header 'Authorization: Bearer dm_raw'";

function stub(status: number, body: unknown) {
  return vi.fn<DaemonRequest>(async () => json(status, body));
}

describe("agents-api", () => {
  it("listAgents GETs /v1/instance/agents and parses rows", async () => {
    const req = stub(200, { agents: [agent, { bogus: true }] });
    const r = await listAgents(req);
    expect(req).toHaveBeenCalledWith("/v1/instance/agents", undefined);
    expect(r).toEqual({ ok: true, value: [agent] });
  });

  it("createAgent POSTs name and role, and reads the raw `token` string and mcpCommand", async () => {
    const req = stub(201, { agent, token: "dm_raw", mcpCommand: CMD });
    const r = await createAgent(req, { name: "Bot", role: "reader" });
    const [path, init] = req.mock.calls[0]!;
    expect(path).toBe("/v1/instance/agents");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({ "Content-Type": "application/json" });
    expect(JSON.parse(init!.body!)).toEqual({ name: "Bot", role: "reader" });
    expect(r).toEqual({ ok: true, value: { agent, token: "dm_raw", mcpCommand: CMD } });
  });

  it("createAgent omits role when not given, and rejects a body whose token is a row", async () => {
    const req = stub(201, { agent, token, mcpCommand: CMD });
    const r = await createAgent(req, { name: "Bot" });
    expect(JSON.parse(req.mock.calls[0]![1]!.body!)).toEqual({ name: "Bot" });
    expect(r.ok).toBe(false);
  });

  it("createAgent surfaces a 409 detail", async () => {
    const req = stub(409, { code: "already_exists", message: "Exists", detail: "An active agent already has that name." });
    const r = await createAgent(req, { name: "Bot" });
    expect(r).toEqual({ ok: false, status: 409, code: "already_exists", text: "An active agent already has that name." });
  });

  it("updateAgent PATCHes /v1/instance/agents/{id} with only the given keys", async () => {
    const req = stub(200, { agent: { ...agent, disabled: true, disabledAt: 9 } });
    const r = await updateAgent(req, "a1", { disabled: true });
    const [path, init] = req.mock.calls[0]!;
    expect(path).toBe("/v1/instance/agents/a1");
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(init!.body!)).toEqual({ disabled: true });
    expect(r.ok && r.value.disabled).toBe(true);
  });

  it("listTokens GETs own tokens, and ?all=1 when all", async () => {
    const req = stub(200, { tokens: [token] });
    expect(await listTokens(req)).toEqual({ ok: true, value: [token] });
    await listTokens(req, true);
    await listTokens(req, false);
    expect(req.mock.calls.map((c) => c[0])).toEqual(["/v1/instance/tokens", "/v1/instance/tokens?all=1", "/v1/instance/tokens"]);
  });

  it("createToken POSTs name and ttlDays, and reads the `token` row and rawToken", async () => {
    const req = stub(201, { token, rawToken: "dm_raw2" });
    const r = await createToken(req, { name: "cli", ttlDays: 30 });
    const [path, init] = req.mock.calls[0]!;
    expect(path).toBe("/v1/instance/tokens");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(init!.body!)).toEqual({ name: "cli", ttlDays: 30 });
    expect(r).toEqual({ ok: true, value: { token, rawToken: "dm_raw2" } });
  });

  it("createToken omits ttlDays when absent, and rejects a body whose token is a string", async () => {
    const req = stub(201, { token: "dm_raw2" });
    const r = await createToken(req, { name: "cli" });
    expect(JSON.parse(req.mock.calls[0]![1]!.body!)).toEqual({ name: "cli" });
    expect(r.ok).toBe(false);
  });

  it("revokeToken DELETEs /v1/instance/tokens/{id}", async () => {
    const req = stub(200, { ok: true });
    const r = await revokeToken(req, "t 1");
    expect(req).toHaveBeenCalledWith("/v1/instance/tokens/t%201", { method: "DELETE" });
    expect(r).toEqual({ ok: true, value: true });
  });
});
