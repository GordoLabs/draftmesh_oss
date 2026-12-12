// Phase 2 exit gate, provider none: `startOss` with NO environment boots a real self-hosted server
// (SQLite MetaStore, temp: store, the OSS front around composeHost, the /mcp door) and a browser
// session, the instance routes and an MCP agent all work against it end to end. Docker-free.
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/sqlite-meta-store";
import type { MetaStore } from "@draftmesh/platform/meta/meta-store";
import { hashSessionToken } from "@draftmesh/server/auth/session-token";
import { startSessionSweep } from "../../src/oss/compose-oss-host.js";
import { startOss } from "../../src/oss/start.js";
import type { OssServerHandle } from "../../src/oss/types.js";

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json<T = Record<string, unknown>>(): T;
}

function request(
  port: number,
  method: string,
  urlPath: string,
  opts: { token?: string; body?: unknown; headers?: Record<string, string>; origin?: boolean } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: urlPath,
        headers: {
          host: `127.0.0.1:${port}`,
          ...(opts.origin === false ? {} : { origin: `http://127.0.0.1:${port}` }),
          ...(opts.token !== undefined ? { authorization: `Bearer ${opts.token}` } : {}),
          ...(payload !== undefined
            ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) }
            : {}),
          ...opts.headers,
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
            json: <T,>() => JSON.parse(body) as T,
          }),
        );
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

const tempDirs: string[] = [];
const handles: OssServerHandle[] = [];
const clients: Client[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-oss-e2e-"));
  tempDirs.push(dir);
  return dir;
}

async function boot(cwd: string, log: string[] = []): Promise<OssServerHandle> {
  const handle = await startOss({ cwd, env: { DRAFTMESH_STORE: "temp:" }, log: (line) => log.push(line), overrides: { port: 0 } });
  handles.push(handle);
  return handle;
}

async function connectMcp(port: number, token: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "oss-e2e-agent", version: "1.0.0" });
  await client.connect(transport);
  clients.push(client);
  return client;
}

async function tool(client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const first = result.content[0];
  if (result.isError === true || first === undefined || first.type !== "text") {
    throw new Error(`${name} failed: ${JSON.stringify(result.content)}`);
  }
  return JSON.parse(first.text) as Record<string, unknown>;
}

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
});

afterAll(async () => {
  for (const h of handles.splice(0)) await h.close().catch(() => {});
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("draftmesh start (provider none) end to end", () => {
  let cwd: string;
  let server: OssServerHandle;
  let port: number;
  let token: string;
  let ws: string;
  let agentToken: string;
  const log: string[] = [];

  beforeAll(async () => {
    resetTipSnapshotCache();
    cwd = tempDir();
    server = await boot(cwd, log);
    port = server.port;
    token = server.internalToken;
  });

  it("boots with no environment, logs where it runs and that temp: is in memory", () => {
    expect(server.publicOrigin).toBe(`http://127.0.0.1:${port}`);
    expect(log).toContain(`DraftMesh is running at http://127.0.0.1:${port}`);
    expect(log.some((l) => /temporary store \(temp:\).*in memory/.test(l))).toBe(true);
  });

  it("discovery hands a same-origin page the internal token", async () => {
    const r = await request(port, "GET", "/__draftmesh/discovery", { headers: { "sec-fetch-site": "same-origin" } });
    expect(r.status).toBe(200);
    expect(r.json()).toMatchObject({ port, token, sameOrigin: true });
  });

  it("lists one workspace named after the folder, with every legacy row field", async () => {
    const r = await request(port, "GET", "/v1/workspaces", { token });
    expect(r.status, r.body).toBe(200);
    const rows = r.json<Array<Record<string, unknown>>>();
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.path).toBe(path.basename(cwd));
    expect(typeof row.ws).toBe("string");
    expect(row).toMatchObject({
      state: "synced",
      syncEnabled: true,
      preexistingGitDetected: false,
      availability: "available",
      access: "owner",
      kind: null,
    });
    expect(typeof row.writesNotice).toBe("string");
    expect((row.writesNotice as string).length).toBeGreaterThan(0);
    ws = row.ws as string;
  });

  it("creates notes.md, reads it, saves an edit on the returned base, and has two versions", async () => {
    const created = await request(port, "PUT", `/v1/workspaces/${ws}/docs/notes.md`, {
      token,
      body: { content: "# Notes\n\nFirst line.\n", baseVersionId: "" },
    });
    expect(created.status, created.body).toBe(200);
    const first = created.json<{ versionId: string }>().versionId;
    expect(typeof first).toBe("string");

    const read = await request(port, "GET", `/v1/workspaces/${ws}/docs/notes.md`, { token });
    expect(read.status).toBe(200);
    expect(read.json<{ content: string; versionId: string }>()).toMatchObject({
      content: "# Notes\n\nFirst line.\n",
      versionId: first,
    });

    const edited = await request(port, "PUT", `/v1/workspaces/${ws}/docs/notes.md`, {
      token,
      body: { content: "# Notes\n\nFirst line.\nSecond line.\n", baseVersionId: first },
    });
    expect(edited.status, edited.body).toBe(200);
    expect(edited.json<{ versionId: string }>().versionId).not.toBe(first);

    const back = await request(port, "GET", `/v1/workspaces/${ws}/docs/notes.md`, { token });
    expect(back.json<{ content: string }>().content).toBe("# Notes\n\nFirst line.\nSecond line.\n");

    const history = await request(port, "GET", `/v1/workspaces/${ws}/docs/notes.md/history`, { token });
    expect(history.status, history.body).toBe(200);
    expect(history.json<{ items: unknown[] }>().items).toHaveLength(2);
  });

  it("adds a comment marker and reads it back on the document", async () => {
    const before = await request(port, "GET", `/v1/workspaces/${ws}/docs/notes.md`, { token });
    const base = before.json<{ versionId: string }>().versionId;
    const added = await request(port, "POST", `/v1/workspaces/${ws}/docs/notes.md/markers`, {
      token,
      body: {
        type: "comment",
        payload: { text: "Is this the right first line?" },
        anchor: { quote: "First line.", spliceByteOffset: 0 },
        baseVersionId: base,
      },
    });
    expect(added.status, added.body).toBe(200);
    const markerId = added.json<{ marker: { id: string } }>().marker.id;

    const read = await request(port, "GET", `/v1/workspaces/${ws}/docs/notes.md`, { token });
    const markers = read.json<{ markers: Array<{ id: string; type: string; payload: { text?: string } }> }>().markers;
    const marker = markers.find((m) => m.id === markerId);
    expect(marker).toBeDefined();
    expect(marker!.type).toBe("comment");
    expect(marker!.payload.text).toBe("Is this the right first line?");
  });

  it("POST /v1/instance/agents with the internal bearer mints a dm_agt_ token shown once", async () => {
    const r = await request(port, "POST", "/v1/instance/agents", { token, body: { name: "bot" } });
    expect(r.status, r.body).toBe(201);
    const body = r.json<{ agent: { name: string; role: string }; token: string; mcpCommand: string }>();
    expect(body.agent).toMatchObject({ name: "bot", role: "collaborator" });
    expect(body.token.startsWith("dm_agt_")).toBe(true);
    expect(body.mcpCommand).toContain(`http://127.0.0.1:${port}/mcp`);
    agentToken = body.token;
  });

  it("an MCP client with the agent token lists, reads, saves, comments, and sees its own attribution", async () => {
    const client = await connectMcp(port, agentToken);
    const listed = await tool(client, "list_workspaces", {});
    expect(JSON.stringify(listed)).toContain(ws);

    const read = await tool(client, "read_doc", { workspaceId: ws, path: "notes.md" });
    expect(read.content).toContain("Second line.");

    const saved = await tool(client, "save_doc", {
      workspaceId: ws,
      path: "notes.md",
      baseVersionId: read.versionId,
      content: `${read.content as string}Written by the agent.\n`,
    });
    expect(typeof saved.versionId).toBe("string");

    const commented = await tool(client, "add_comment", {
      workspaceId: ws,
      path: "notes.md",
      baseVersionId: saved.versionId,
      anchor: { quote: "Written by the agent." },
      text: "Agent note.",
    });
    expect((commented.marker as { id: string }).id).toBeTruthy();

    const history = await tool(client, "read_history", { workspaceId: ws, path: "notes.md" });
    const items = history.items as Array<Record<string, unknown>>;
    const newest = items[0]!;
    expect(newest.principalKind).toBe("agent");
    expect(JSON.stringify(newest)).toContain("bot");

    // And the browser-side read shows the agent's edit.
    const back = await request(port, "GET", `/v1/workspaces/${ws}/docs/notes.md`, { token });
    expect(back.json<{ content: string }>().content).toContain("Written by the agent.");
  });

  it("a client-sent x-dm-principal-id without the bearer is 401", async () => {
    const r = await request(port, "GET", "/v1/workspaces", {
      headers: { "x-dm-principal-id": "someone", "x-dm-principal-org": server.installId },
    });
    expect(r.status).toBe(401);
  });

  it("persists the MetaStore: a restart keeps the workspace row and the agent, and the token still works", async () => {
    expect(fs.existsSync(path.join(cwd, ".draftmesh", "meta.db"))).toBe(true);
    await server.close();
    await server.close(); // idempotent

    resetTipSnapshotCache();
    const again = await boot(cwd);
    expect(again.installId).toBe(server.installId);
    expect(again.internalToken).not.toBe(token);

    const rows = await request(again.port, "GET", "/v1/workspaces", { token: again.internalToken });
    expect(rows.status).toBe(200);
    expect(rows.json<Array<{ ws: string }>>().map((r) => r.ws)).toEqual([ws]);

    const agents = await again.meta.agents.list();
    expect(agents.map((a) => a.name)).toEqual(["bot"]);

    // temp: keeps documents in memory only: they are gone after the restart.
    const gone = await request(again.port, "GET", `/v1/workspaces/${ws}/docs/notes.md`, { token: again.internalToken });
    expect(gone.status).toBe(404);

    const client = await connectMcp(again.port, agentToken);
    const listed = await tool(client, "list_workspaces", {});
    expect(JSON.stringify(listed)).toContain(ws);
  });
});

describe("startSessionSweep", () => {
  let meta: MetaStore;
  const logs: string[] = [];

  afterEach(async () => {
    logs.length = 0;
    await meta?.close().catch(() => {});
  });

  const session = async (memberId: string, label: string, expiresAt: number) =>
    meta.sessions.create({ tokenHash: hashSessionToken(label), memberId, csrf: "c", expiresAt, userAgent: null });
  const present = async (label: string) => (await meta.sessions.getByTokenHash(hashSessionToken(label))) !== null;

  it("deletes expired sessions at boot and again on each tick, and keeps live ones", async () => {
    meta = await openSqliteMetaStore(":memory:");
    const member = await meta.members.create({ email: "m@example.com", displayName: "M", role: "editor", passwordHash: "x" });
    let t = Date.now();
    await session(member.id, "expired-at-boot", t - 1);
    await session(member.id, "live", t + 60 * 60 * 1000);

    const sweep = startSessionSweep(meta, { intervalMs: 20, log: (l) => logs.push(l), now: () => t });
    try {
      await sweep.initial;
      expect(await present("expired-at-boot")).toBe(false);
      expect(await present("live")).toBe(true);

      await session(member.id, "expires-later", t + 10);
      t += 11;
      const deadline = Date.now() + 2000;
      while ((await present("expires-later")) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      expect(await present("expires-later")).toBe(false);
      expect(await present("live")).toBe(true);
    } finally {
      sweep.stop();
    }
    expect(logs).toEqual([]);
  });

  it("a failing sweep is logged, never thrown, and stop() ends the ticks", async () => {
    let calls = 0;
    meta = {
      sessions: {
        deleteExpired: async () => {
          calls++;
          throw new Error("disk gone");
        },
      },
      close: async () => {},
    } as unknown as MetaStore;
    const sweep = startSessionSweep(meta, { intervalMs: 10, log: (l) => logs.push(l) });
    await expect(sweep.initial).resolves.toBeUndefined();
    expect(logs[0]).toContain("disk gone");
    await new Promise((r) => setTimeout(r, 40));
    sweep.stop();
    const after = calls;
    expect(after).toBeGreaterThan(1);
    await new Promise((r) => setTimeout(r, 40));
    expect(calls).toBe(after);
  });
});
