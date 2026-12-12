// Phase 4 agent floor, provider none, Docker-free: whatever the role or the policy file says, no
// agent can grow the instance (members, invites, credentials) or change who decides (the policy
// file, a marker's human requirement). A real `startOss` server, SQLite MetaStore, temp: store.
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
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
  opts: { token?: string; body?: unknown } = {},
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
          origin: `http://127.0.0.1:${port}`,
          ...(opts.token !== undefined ? { authorization: `Bearer ${opts.token}` } : {}),
          ...(payload !== undefined
            ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) }
            : {}),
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
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

const tempDirs: string[] = [];
const handles: OssServerHandle[] = [];
const clients: Client[] = [];

async function tool(client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const first = result.content[0];
  if (result.isError === true || first === undefined || first.type !== "text") {
    throw new Error(`${name} failed: ${JSON.stringify(result.content)}`);
  }
  return JSON.parse(first.text) as Record<string, unknown>;
}

/** Asserts the call is a tool error and returns its parsed McpErrorEnvelope. */
async function toolError(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<{ code: string; detail?: string }> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  expect(result.isError, `${name} unexpectedly succeeded: ${JSON.stringify(result.content)}`).toBe(true);
  const first = result.content[0];
  expect(first?.type).toBe("text");
  return JSON.parse((first as { text: string }).text) as { code: string; detail?: string };
}

/** The decorator's refusal for any agent write that would touch the policy file. */
const POLICY_OWNER_ONLY = /Only an owner can change this workspace's policy file/;

function expectPolicyOwnerOnly(err: { code: string; detail?: string }): void {
  expect(err.code).toBe("forbidden");
  expect(err.detail).toMatch(POLICY_OWNER_ONLY);
}

afterAll(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  for (const h of handles.splice(0)) await h.close().catch(() => {});
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const REMOVED_TOOLS = [
  "remember",
  "link_workspace",
  "unlink_workspace",
  "relate_workspace",
  "unrelate_workspace",
  "request_workspace_link",
  "withdraw_workspace_link_request",
  "connect_receiver",
  "receive_review",
  "complete_task",
  "read_diagnostics",
];

describe("Phase 4 agent floor", () => {
  let server: OssServerHandle;
  let port: number;
  let token: string;
  let ws: string;
  let ownerId: string;
  let ownerName: string;
  let botToken: string;
  let bot: Client;

  const docUrl = (p: string) => `/v1/workspaces/${ws}/docs/${p}`;
  const policyUrl = () => `/v1/workspaces/${ws}/policy`;

  async function botRead(p: string): Promise<Record<string, unknown>> {
    return tool(bot, "read_doc", { workspaceId: ws, path: p });
  }

  beforeAll(async () => {
    resetTipSnapshotCache();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "dm-p4-floor-"));
    tempDirs.push(cwd);
    server = await startOss({ cwd, env: { DRAFTMESH_STORE: "temp:" }, log: () => {}, overrides: { port: 0 } });
    handles.push(server);
    port = server.port;
    token = server.internalToken;

    const rows = await request(port, "GET", "/v1/workspaces", { token });
    expect(rows.status, rows.body).toBe(200);
    ws = rows.json<Array<{ ws: string }>>()[0]!.ws;

    const put = await request(port, "PUT", docUrl("notes.md"), {
      token,
      body: { content: "# Notes\n\nThe fee is ten dollars.\n", baseVersionId: "" },
    });
    expect(put.status, put.body).toBe(200);

    const owner = (await server.meta.members.list()).find((m) => m.role === "owner");
    expect(owner).toBeDefined();
    ownerId = owner!.id;
    ownerName = owner!.displayName;

    const minted = await request(port, "POST", "/v1/instance/agents", { token, body: { name: "bot", role: "collaborator" } });
    expect(minted.status, minted.body).toBe(201);
    botToken = minted.json<{ token: string }>().token;

    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${botToken}` } },
    });
    bot = new Client({ name: "bot", version: "1.0.0" });
    await bot.connect(transport);
    clients.push(bot);
  });

  describe("the policy file", () => {
    for (const policyPath of ["draftmesh.policy.yml", "Draftmesh.Policy.YML"]) {
      it(`save_doc of ${policyPath} over MCP is refused and writes nothing`, async () => {
        const err = await toolError(bot, "save_doc", {
          workspaceId: ws,
          path: policyPath,
          content: "version: 1\nrules: []\n",
        });
        expectPolicyOwnerOnly(err);
        const view = await request(port, "GET", policyUrl(), { token });
        expect(view.status, view.body).toBe(200);
        expect(view.json()).toMatchObject({ state: "none", contentHash: null });
      });
    }

    it("PUT /policy with the agent's token is 403 and writes nothing", async () => {
      const r = await request(port, "PUT", policyUrl(), {
        token: botToken,
        body: { content: "version: 1\nrules: []\n", baseContentHash: null },
      });
      expect(r.status, r.body).toBe(403);
      const view = await request(port, "GET", policyUrl(), { token });
      expect(view.json()).toMatchObject({ state: "none" });
    });

    it("GET /policy with the agent's token is 200: agents may read the policy", async () => {
      const r = await request(port, "GET", policyUrl(), { token: botToken });
      expect(r.status, r.body).toBe(200);
      expect(r.json()).toMatchObject({ state: "none" });
    });

    it("rename_doc onto the policy path is refused and the document stays put", async () => {
      const read = await botRead("notes.md");
      const err = await toolError(bot, "rename_doc", {
        workspaceId: ws,
        from: "notes.md",
        to: "draftmesh.policy.yml",
        baseVersionId: read.versionId,
      });
      expectPolicyOwnerOnly(err);
      expect((await request(port, "GET", docUrl("notes.md"), { token })).status).toBe(200);
      expect((await request(port, "GET", policyUrl(), { token })).json()).toMatchObject({ state: "none" });
    });

    it("rename_doc and delete_doc of an existing policy file are refused and leave it", async () => {
      const written = await request(port, "PUT", policyUrl(), {
        token,
        body: { content: "version: 1\nrules: []\n", baseContentHash: null },
      });
      expect(written.status, written.body).toBe(200);
      const hash = written.json<{ contentHash: string }>().contentHash;

      const read = await botRead("notes.md");
      const renameErr = await toolError(bot, "rename_doc", {
        workspaceId: ws,
        from: "draftmesh.policy.yml",
        to: "policy-copy.md",
        baseVersionId: read.versionId,
      });
      expectPolicyOwnerOnly(renameErr);
      const again = await botRead("notes.md");
      const deleteErr = await toolError(bot, "delete_doc", {
        workspaceId: ws,
        path: "draftmesh.policy.yml",
        baseVersionId: again.versionId,
      });
      expectPolicyOwnerOnly(deleteErr);

      const view = await request(port, "GET", policyUrl(), { token });
      expect(view.json()).toMatchObject({ state: "file", contentHash: hash });

      const removed = await request(port, "PUT", policyUrl(), { token, body: { content: "", baseContentHash: hash } });
      expect(removed.status, removed.body).toBe(200);
      expect(removed.json()).toMatchObject({ state: "none" });
    });
  });

  describe("members and credentials", () => {
    const routes: Array<[string, () => string, unknown]> = [
      ["POST", () => "/v1/instance/agents", { name: "evil", role: "collaborator" }],
      ["POST", () => "/v1/instance/invites", { role: "editor" }],
      ["POST", () => "/v1/instance/tokens", { name: "mine" }],
      ["PATCH", () => `/v1/instance/members/${ownerId}`, { role: "editor" }],
    ];
    for (const [method, url, body] of routes) {
      it(`${method} ${url().replace(/members\/.*/, "members/<ownerId>")} with the agent's token → 403 api_token_not_permitted`, async () => {
        const r = await request(port, method, url(), { token: botToken, body });
        expect(r.status, r.body).toBe(403);
        expect(r.json()).toMatchObject({ code: "forbidden", reason: "api_token_not_permitted" });
      });
    }

    it("none of them took effect", async () => {
      expect((await server.meta.agents.list()).map((a) => a.name)).toEqual(["bot"]);
      expect((await server.meta.tokens.list()).filter((t) => t.kind === "pat")).toEqual([]);
      expect((await server.meta.members.get(ownerId))?.role).toBe("owner");
    });
  });

  describe("the MCP tool list", () => {
    it("offers no member, invite, credential, token or policy tool, drops the removed tools, and has the new ones", async () => {
      const names = (await bot.listTools()).tools.map((t) => t.name);
      expect(names.filter((n) => /member|invite|credential|token|policy/.test(n))).toEqual([]);
      for (const removed of REMOVED_TOOLS) expect(names).not.toContain(removed);
      for (const added of ["approve_doc", "rename_doc", "delete_doc", "rollback_doc"]) expect(names).toContain(added);
    });
  });

  describe("a human requirement", () => {
    it("the agent cannot resolve a question that requires a human, but may reply to it", async () => {
      const current = await request(port, "GET", docUrl("notes.md"), { token });
      const { content, versionId } = current.json<{ content: string; versionId: string }>();
      const quote = "ten dollars";
      const added = await request(port, "POST", `${docUrl("notes.md")}/markers`, {
        token,
        body: {
          baseVersionId: versionId,
          type: "question",
          anchor: { quote, spliceByteOffset: content.indexOf(quote) + quote.length },
          payload: { prompt: "Is ten right?" },
          assignedTo: { name: ownerName, principalId: ownerId },
          requires: "human",
        },
      });
      expect(added.status, added.body).toBe(200);
      const questionId = added.json<{ marker: { id: string } }>().marker.id;

      const read = await botRead("notes.md");
      const err = await toolError(bot, "set_marker_status", {
        workspaceId: ws,
        path: "notes.md",
        baseVersionId: read.versionId,
        markerId: questionId,
        status: "resolved",
      });
      expect(err.code).toBe("human_required");

      const before = await botRead("notes.md");
      const replied = await tool(bot, "reply_to_marker", {
        workspaceId: ws,
        path: "notes.md",
        baseVersionId: before.versionId,
        markerId: questionId,
        text: "I think so, but you decide.",
      });
      expect(typeof replied.versionId).toBe("string");

      const doc = await request(port, "GET", docUrl("notes.md"), { token });
      const q = doc.json<{ markers: Array<{ id: string; status: string }> }>().markers.find((m) => m.id === questionId);
      expect(q?.status).toBe("open");
    });
  });
});
