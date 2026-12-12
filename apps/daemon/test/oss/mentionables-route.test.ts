// GET /v1/workspaces/{ws}/mentionables on the OSS host: the instance roster in the shape
// apps/web `parseMentionables` reads ({name, principalId, principalKind} rows) — enabled members as people, enabled agents flagged as
// agents, never an email; provider none lists the local owner alone. Docker-free (temp: store).
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashSessionToken } from "@draftmesh/server/auth/session-token";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import type { OssPerson } from "@draftmesh/server/docs/doc-access-types";
import { createInstanceAdmin } from "../../src/oss/instance-admin.js";
import { createOssMentionables } from "../../src/oss/mentionables.js";
import { startOss } from "../../src/oss/start.js";
import type { OssServerHandle } from "../../src/oss/types.js";

interface Reply {
  status: number;
  body: string;
  json<T = Record<string, unknown>>(): T;
}

function request(
  port: number,
  method: string,
  urlPath: string,
  opts: { token?: string; cookie?: string } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: urlPath,
        headers: {
          host: `127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port}`,
          ...(opts.token !== undefined ? { authorization: `Bearer ${opts.token}` } : {}),
          ...(opts.cookie !== undefined ? { cookie: opts.cookie } : {}),
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body, json: <T,>() => JSON.parse(body) as T }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const handles: OssServerHandle[] = [];
const tempDirs: string[] = [];

async function boot(env: Record<string, string>): Promise<{ server: OssServerHandle }> {
  resetTipSnapshotCache();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "dm-oss-mentionables-"));
  tempDirs.push(cwd);
  const server = await startOss({ cwd, env: { DRAFTMESH_STORE: "temp:", ...env }, log: () => {}, overrides: { port: 0 } });
  handles.push(server);
  return { server };
}

async function firstWorkspace(port: number, auth: { token: string; cookie?: string }): Promise<string> {
  const r = await request(port, "GET", "/v1/workspaces", auth);
  expect(r.status, r.body).toBe(200);
  return r.json<Array<{ ws: string }>>()[0]!.ws;
}

afterAll(async () => {
  for (const h of handles.splice(0)) await h.close().catch(() => {});
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("mentionables (provider none)", () => {
  let server: OssServerHandle;
  let ws: string;

  beforeAll(async () => {
    ({ server } = await boot({}));
    ws = await firstWorkspace(server.port, { token: server.internalToken });
  });

  it("lists the local owner alone — no other member, no agent — in the web's shape", async () => {
    const owner = (await server.meta.members.list())[0]!;
    // Rows the browser can never act as under provider none.
    await server.meta.members.create({ email: "other@example.com", displayName: "Other Person", role: "editor", passwordHash: null });
    const admin = createInstanceAdmin({ meta: server.meta, publicOrigin: () => server.publicOrigin, providerKind: "none" });
    await admin.createAgent({ name: "none-bot", worksFor: owner.id, createdBy: owner.id });

    const r = await request(server.port, "GET", `/v1/workspaces/${ws}/mentionables`, { token: server.internalToken });
    expect(r.status, r.body).toBe(200);
    expect(r.json()).toEqual({
      people: [{ name: owner.displayName, principalId: owner.id, principalKind: "user" }],
      groups: [],
      agents: [],
      partial: false,
    });
  });

  it("answers an unknown workspace 404 and a non-GET 405", async () => {
    const unknown = await request(server.port, "GET", `/v1/workspaces/01ZZZZZZZZZZZZZZZZZZZZZZZZ/mentionables`, {
      token: server.internalToken,
    });
    expect(unknown.status).toBe(404);
    const post = await request(server.port, "POST", `/v1/workspaces/${ws}/mentionables`, { token: server.internalToken });
    expect(post.status).toBe(405);
  });

  it("refuses a caller without the internal bearer", async () => {
    const r = await request(server.port, "GET", `/v1/workspaces/${ws}/mentionables`);
    expect(r.status).toBe(401);
  });
});

describe("mentionables (provider builtin)", () => {
  let server: OssServerHandle;
  let ws: string;
  let cookie: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    ({ server } = await boot({ DRAFTMESH_AUTH_PROVIDER: "builtin" }));
    const meta = server.meta;
    const owner = await meta.members.create({ email: "olive@example.com", displayName: "Olive Owner", role: "owner", passwordHash: "h" });
    const editor = await meta.members.create({ email: "ed@example.com", displayName: "Ed Editor", role: "editor", passwordHash: "h" });
    const gone = await meta.members.create({ email: "gone@example.com", displayName: "Gone Member", role: "commenter", passwordHash: "h" });
    await meta.members.update(gone.id, { disabledAt: Date.now() });
    const admin = createInstanceAdmin({ meta, publicOrigin: () => server.publicOrigin, providerKind: "builtin" });
    const bot = await admin.createAgent({ name: "Doc Bot", worksFor: owner.id, createdBy: owner.id });
    const off = await admin.createAgent({ name: "Off Bot", worksFor: owner.id, createdBy: owner.id });
    await meta.agents.update(off.agent.id, { disabledAt: Date.now() });
    Object.assign(ids, { owner: owner.id, editor: editor.id, gone: gone.id, bot: bot.agent.id, off: off.agent.id });

    await meta.sessions.create({ tokenHash: hashSessionToken("editor-session-0000000000"), memberId: editor.id, csrf: "c", expiresAt: Date.now() + 1e9, userAgent: null });
    cookie = "dm_session=editor-session-0000000000";
    ws = await firstWorkspace(server.port, { token: server.internalToken, cookie });
  });

  it("lists enabled members as people and enabled agents as agents, never an email", async () => {
    const r = await request(server.port, "GET", `/v1/workspaces/${ws}/mentionables`, { token: server.internalToken, cookie });
    expect(r.status, r.body).toBe(200);
    const body = r.json<{ people: unknown[]; agents: unknown[]; groups: unknown[]; partial: boolean }>();
    expect(body.people).toEqual(
      expect.arrayContaining([
        { name: "Olive Owner", principalId: ids["owner"], principalKind: "user" },
        { name: "Ed Editor", principalId: ids["editor"], principalKind: "user" },
      ]),
    );
    expect(body.people).toHaveLength(2);
    expect(body.agents).toEqual([{ name: "Doc Bot", principalId: ids["bot"], principalKind: "agent" }]);
    expect(body.groups).toEqual([]);
    expect(body.partial).toBe(false);
    expect(r.body).not.toMatch(/@example\.com/);
    expect(r.body).not.toContain(ids["gone"]!);
    expect(r.body).not.toContain(ids["off"]!);
  });

  it("needs a session: the internal bearer alone is refused", async () => {
    const r = await request(server.port, "GET", `/v1/workspaces/${ws}/mentionables`, { token: server.internalToken });
    expect(r.status).toBe(401);
  });
});

describe("createOssMentionables", () => {
  const person = (kind: "user" | "agent", principalId: string, name: string): OssPerson => ({
    kind,
    principalId,
    name,
    role: kind === "user" ? "editor" : "reader",
    may: { decide: "allow", answer: "allow", approve: "allow" },
  });

  it("passes doc-access's refusal through unchanged (the workspace read gate)", async () => {
    const seam = createOssMentionables({ access: { people: async () => ({ ok: false, error: { code: "not_found" } }) } });
    expect(await seam.list("ws", {} as never)).toEqual({ ok: false, error: { code: "not_found" } });
  });

  it("asks doc-access workspace-grained (path null) for the named workspace", async () => {
    const calls: unknown[] = [];
    const seam = createOssMentionables({
      access: {
        people: async (_ctx, wsId, p) => {
          calls.push([wsId, p]);
          return { ok: true, value: [person("user", "m1", "Ann"), person("agent", "agent-1", "Bot")] };
        },
      },
    });
    const r = await seam.list("WS1", {} as never);
    expect(calls).toEqual([["WS1", null]]);
    expect(r).toEqual({
      ok: true,
      value: {
        people: [{ name: "Ann", principalId: "m1", principalKind: "user" }],
        groups: [],
        agents: [{ name: "Bot", principalId: "agent-1", principalKind: "agent" }],
        partial: false,
      },
    });
  });
});
