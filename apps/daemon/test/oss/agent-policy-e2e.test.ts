// Phase 4 done-when, provider none, Docker-free: a real self-hosted server (`startOss`, SQLite
// MetaStore, temp: store). The person is the local owner (the internal token); the agents are
// registered `dm_agt_` agents speaking MCP over `/mcp`.
//
//  - an agent accepts a peer's suggestion and approves, attributed "(agent, for <owner>)";
//  - each of the three human requirements (one request, a folder rule, the workspace rule)
//    refuses the agent with human_required;
//  - a person lifts each one and the agent then succeeds;
//  - a person can always act under the requirement.
//
// Every write moves the workspace head (the owner's policy PUTs commit too), so each MCP write and
// marker PATCH reads its base IMMEDIATELY before, never from a remembered value.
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

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-p4-policy-e2e-"));
  tempDirs.push(dir);
  return dir;
}

async function boot(cwd: string): Promise<OssServerHandle> {
  const handle = await startOss({ cwd, env: { DRAFTMESH_STORE: "temp:" }, log: () => {}, overrides: { port: 0 } });
  handles.push(handle);
  return handle;
}

async function connectMcp(port: number, token: string, name: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name, version: "1.0.0" });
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

interface Envelope {
  code: string;
  detail?: string;
  humanRequired?: {
    source: string;
    action: string;
    roles: string[];
    markerId?: string;
    ruleIndex?: number;
    policyPath?: string;
  };
}

/** Asserts the call is a tool error and returns its parsed McpErrorEnvelope. */
async function toolError(client: Client, name: string, args: Record<string, unknown>): Promise<Envelope> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  expect(result.isError, `${name} unexpectedly succeeded: ${JSON.stringify(result.content)}`).toBe(true);
  const first = result.content[0];
  expect(first?.type).toBe("text");
  return JSON.parse((first as { text: string }).text) as Envelope;
}

afterAll(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  for (const h of handles.splice(0)) await h.close().catch(() => {});
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("Phase 4 done-when: agents decide as peers until a person is required", () => {
  let port: number;
  let token: string;
  let ws: string;
  let ownerId: string;
  let ownerName: string;
  let drafter: Client;
  let releaseBot: Client;
  let requestId: string;

  const docUrl = (p: string) => `/v1/workspaces/${ws}/docs/${p}`;

  /** The current base, read immediately before a write. */
  async function headOf(p: string): Promise<string> {
    const r = await request(port, "GET", docUrl(p), { token });
    expect(r.status, r.body).toBe(200);
    return r.json<{ versionId: string }>().versionId;
  }

  async function agentApprove(client: Client, p: string): Promise<Record<string, unknown>> {
    const read = await tool(client, "read_doc", { workspaceId: ws, path: p });
    return tool(client, "approve_doc", { workspaceId: ws, path: p, baseVersionId: read.versionId });
  }

  async function agentApproveRefused(client: Client, p: string): Promise<Envelope> {
    const read = await tool(client, "read_doc", { workspaceId: ws, path: p });
    return toolError(client, "approve_doc", { workspaceId: ws, path: p, baseVersionId: read.versionId });
  }

  async function putPolicy(content: string, baseContentHash: string | null): Promise<Reply> {
    return request(port, "PUT", `/v1/workspaces/${ws}/policy`, { token, body: { content, baseContentHash } });
  }

  async function policyHash(): Promise<string | null> {
    const r = await request(port, "GET", `/v1/workspaces/${ws}/policy`, { token });
    expect(r.status, r.body).toBe(200);
    return r.json<{ contentHash: string | null }>().contentHash;
  }

  beforeAll(async () => {
    resetTipSnapshotCache();
    const server = await boot(tempDir());
    port = server.port;
    token = server.internalToken;

    const rows = await request(port, "GET", "/v1/workspaces", { token });
    expect(rows.status, rows.body).toBe(200);
    ws = rows.json<Array<{ ws: string }>>()[0]!.ws;

    for (const [p, content] of [
      ["notes.md", "# Notes\n\nThe fee is ten dollars.\n"],
      ["contracts/msa.md", "# MSA\n\nTerm: one year.\n"],
    ] as const) {
      const put = await request(port, "PUT", docUrl(p), { token, body: { content, baseVersionId: "" } });
      expect(put.status, put.body).toBe(200);
    }

    // provider none has no /v1/auth/me body; the local owner is the MetaStore's owner member.
    const owner = (await server.meta.members.list()).find((m) => m.role === "owner");
    expect(owner).toBeDefined();
    ownerId = owner!.id;
    ownerName = owner!.displayName;

    const tokens: Record<string, string> = {};
    for (const name of ["drafter", "release-bot"]) {
      const r = await request(port, "POST", "/v1/instance/agents", { token, body: { name, role: "collaborator" } });
      expect(r.status, r.body).toBe(201);
      tokens[name] = r.json<{ token: string }>().token;
    }
    drafter = await connectMcp(port, tokens["drafter"]!, "drafter");
    releaseBot = await connectMcp(port, tokens["release-bot"]!, "release-bot");
  });

  describe("1. peer decision and attribution", () => {
    it("drafter suggests, release-bot accepts it and the document changes", async () => {
      const read = await tool(drafter, "read_doc", { workspaceId: ws, path: "notes.md" });
      const suggested = await tool(drafter, "suggest_edit", {
        workspaceId: ws,
        path: "notes.md",
        baseVersionId: read.versionId,
        anchor: { quote: "ten" },
        op: "replace",
        replacement: "twelve",
      });
      const markerId =
        (suggested.marker as { id?: string } | undefined)?.id ?? (suggested.markerId as string | undefined);
      expect(typeof markerId).toBe("string");

      const before = await tool(releaseBot, "read_doc", { workspaceId: ws, path: "notes.md" });
      await tool(releaseBot, "decide_suggestion", {
        workspaceId: ws,
        path: "notes.md",
        baseVersionId: before.versionId,
        markerId,
        action: "accept",
      });
      const after = await tool(releaseBot, "read_doc", { workspaceId: ws, path: "notes.md" });
      expect(after.content).toContain("The fee is twelve dollars.");
    });

    it("release-bot approves, attributed as an agent working for the owner, on the marker and in history", async () => {
      const approved = await agentApprove(releaseBot, "notes.md");
      expect(approved.byline).toBe(`Approved by release-bot (agent, for ${ownerName})`);
      expect(approved.decision).toBe("approved");
      const approvalId = approved.markerId as string;
      expect(typeof approvalId).toBe("string");

      const found = await tool(releaseBot, "query_markers", { workspaceId: ws, type: "approval" });
      const items = found.items as Array<{ docPath: string; marker: Record<string, unknown> }>;
      const record = items.find((i) => i.marker.id === approvalId)?.marker;
      expect(record, JSON.stringify(found)).toBeDefined();
      expect(record!.principalKind).toBe("agent");
      expect((record!.onBehalfOf as { principalId?: string } | undefined)?.principalId).toBe(ownerId);

      const history = await request(port, "GET", `${docUrl("notes.md")}/history`, { token });
      expect(history.status, history.body).toBe(200);
      const newest = history.json<{ items: Array<Record<string, unknown>> }>().items[0]!;
      expect(newest.principalKind).toBe("agent");
      expect(newest.onBehalfOf).toEqual({ name: ownerName, principalId: ownerId });
    });

    it("whoami on the document reports approve allowed and who the agent works for", async () => {
      const me = await tool(releaseBot, "whoami", { workspaceId: ws, path: "notes.md" });
      expect((me.may as { actions: Record<string, string> }).actions.approve).toBe("allow");
      expect((me.worksFor as { principalId: string }).principalId).toBe(ownerId);
    });
  });

  describe("2. a request that requires a human", () => {
    it("the owner places an approval request that requires a human", async () => {
      const added = await request(port, "POST", `${docUrl("notes.md")}/markers`, {
        token,
        body: {
          baseVersionId: await headOf("notes.md"),
          type: "approval_request",
          anchor: { quote: "", spliceByteOffset: 0 },
          payload: {},
          assignedTo: { name: ownerName, principalId: ownerId },
          requires: "human",
        },
      });
      expect(added.status, added.body).toBe(200);
      requestId = added.json<{ marker: { id: string } }>().marker.id;
      expect(typeof requestId).toBe("string");
    });

    it("release-bot's approve_doc is refused with human_required naming the request", async () => {
      const err = await agentApproveRefused(releaseBot, "notes.md");
      expect(err.code).toBe("human_required");
      expect(err.humanRequired?.source).toBe("request");
      expect(err.humanRequired?.markerId).toBe(requestId);
      expect(err.humanRequired?.roles).toContain("owner");
      expect(typeof err.detail).toBe("string");
      expect(err.detail!.length).toBeGreaterThan(0);
    });

    it("the refused agent may still reply in the thread", async () => {
      const read = await tool(releaseBot, "read_doc", { workspaceId: ws, path: "notes.md" });
      const replied = await tool(releaseBot, "reply_to_marker", {
        workspaceId: ws,
        path: "notes.md",
        baseVersionId: read.versionId,
        markerId: requestId,
        text: "Looks right to me; handing the sign-off to you.",
      });
      expect(typeof replied.versionId).toBe("string");
    });

    it("release-bot cannot resolve the request", async () => {
      const read = await tool(releaseBot, "read_doc", { workspaceId: ws, path: "notes.md" });
      const err = await toolError(releaseBot, "set_marker_status", {
        workspaceId: ws,
        path: "notes.md",
        baseVersionId: read.versionId,
        markerId: requestId,
        status: "resolved",
      });
      expect(err.code).toBe("human_required");
    });

    it("release-bot cannot save the request's marker bytes away", async () => {
      const read = await tool(releaseBot, "read_doc", { workspaceId: ws, path: "notes.md" });
      const content = read.content as string;
      expect(content).toContain(requestId);
      const stripped = content.replace(/<!-- @draftmesh\{[\s\S]*?\} -->/g, (env) => (env.includes(requestId) ? "" : env));
      expect(stripped).not.toContain(requestId);
      const err = await toolError(releaseBot, "save_doc", {
        workspaceId: ws,
        path: "notes.md",
        baseVersionId: read.versionId,
        content: stripped,
      });
      expect(err.code).toBe("human_required");
      const still = await request(port, "GET", docUrl("notes.md"), { token });
      expect(still.json<{ content: string }>().content).toContain(requestId);
    });

    it("the owner lifts the requirement and release-bot's approve_doc then succeeds", async () => {
      const lifted = await request(port, "PATCH", `${docUrl("notes.md")}/markers/${requestId}`, {
        token,
        body: { requires: null, baseVersionId: await headOf("notes.md") },
      });
      expect(lifted.status, lifted.body).toBe(200);

      const approved = await agentApprove(releaseBot, "notes.md");
      expect(approved.decision).toBe("approved");
      expect(typeof approved.versionId).toBe("string");
    });
  });

  describe("3. a folder rule", () => {
    let hash: string;

    it("the workspace starts with no policy file", async () => {
      const r = await request(port, "GET", `/v1/workspaces/${ws}/policy`, { token });
      expect(r.status, r.body).toBe(200);
      expect(r.json()).toMatchObject({ state: "none", contentHash: null });
    });

    it("the owner writes a rule requiring a human to approve contracts/**", async () => {
      const r = await putPolicy(
        'version: 1\nrules:\n  - paths: ["contracts/**"]\n    actions: { approve: human }\n',
        null,
      );
      expect(r.status, r.body).toBe(200);
      const view = r.json<{ state: string; contentHash: string }>();
      expect(view.state).toBe("file");
      expect(typeof view.contentHash).toBe("string");
      hash = view.contentHash;
    });

    it("release-bot's approve_doc on contracts/msa.md is refused by rule 0 of the policy file", async () => {
      const err = await agentApproveRefused(releaseBot, "contracts/msa.md");
      expect(err.code).toBe("human_required");
      expect(err.humanRequired).toMatchObject({ source: "rule", ruleIndex: 0, policyPath: "draftmesh.policy.yml" });
    });

    it("the folder rule does not reach notes.md", async () => {
      const approved = await agentApprove(releaseBot, "notes.md");
      expect(approved.decision).toBe("approved");
    });

    it("whoami on contracts/msa.md reports approve human_required", async () => {
      const me = await tool(releaseBot, "whoami", { workspaceId: ws, path: "contracts/msa.md" });
      expect((me.may as { actions: Record<string, string> }).actions.approve).toBe("human_required");
    });

    it("a person can still approve under the rule", async () => {
      const r = await request(port, "POST", `${docUrl("contracts/msa.md")}/approvals`, {
        token,
        body: { decision: "approved", baseVersionId: await headOf("contracts/msa.md") },
      });
      expect(r.status, r.body).toBe(200);
    });

    it("the owner removes the file and release-bot's approve_doc then succeeds", async () => {
      const r = await putPolicy("", hash);
      expect(r.status, r.body).toBe(200);
      expect(r.json<{ state: string }>().state).toBe("none");

      const approved = await agentApprove(releaseBot, "contracts/msa.md");
      expect(approved.decision).toBe("approved");
    });
  });

  describe("4. a workspace rule", () => {
    it("a path-less rule refuses the agent anywhere; removing it lets the agent approve", async () => {
      const put = await putPolicy("version: 1\nrules:\n  - actions: { approve: human }\n", null);
      expect(put.status, put.body).toBe(200);
      const hash = put.json<{ contentHash: string }>().contentHash;

      const err = await agentApproveRefused(releaseBot, "notes.md");
      expect(err.code).toBe("human_required");
      expect(err.humanRequired?.source).toBe("rule");

      const removed = await putPolicy("", hash);
      expect(removed.status, removed.body).toBe(200);
      expect(removed.json<{ state: string }>().state).toBe("none");

      const approved = await agentApprove(releaseBot, "notes.md");
      expect(approved.decision).toBe("approved");
    });
  });

  describe("4b. the owner's own personal token is not the owner in person", () => {
    let pat: string;
    let patClient: Client;

    const approveOver = async (bearer: string, p: string): Promise<Reply> =>
      request(port, "POST", `${docUrl(p)}/approvals`, {
        token: bearer,
        body: { decision: "approved", baseVersionId: await headOf(p) },
      });

    beforeAll(async () => {
      const minted = await request(port, "POST", "/v1/instance/tokens", { token, body: { name: "owner laptop" } });
      expect(minted.status).toBe(201);
      pat = minted.json<{ rawToken: string }>().rawToken;
      patClient = await connectMcp(port, pat, "owner-laptop");
    });

    it("under a human rule it is refused on /v1 and /mcp, and whoami says so; the owner still may", async () => {
      const put = await putPolicy('version: 1\nrules:\n  - paths: ["contracts/**"]\n    actions: { approve: human }\n', null);
      expect(put.status, put.body).toBe(200);

      const v1 = await approveOver(pat, "contracts/msa.md");
      expect(v1.status, v1.body).toBe(403);
      expect(v1.body).toContain("human_required");
      expect(v1.body).toContain("signed in to DraftMesh in a browser");

      const mcp = await agentApproveRefused(patClient, "contracts/msa.md");
      expect(mcp.code).toBe("human_required");
      expect(mcp.humanRequired).toMatchObject({ source: "rule", ruleIndex: 0, viaToken: true });

      const me = await tool(patClient, "whoami", { workspaceId: ws, path: "contracts/msa.md" });
      expect((me.may as { actions: Record<string, string> }).actions.approve).toBe("human_required");

      const person = await approveOver(token, "contracts/msa.md");
      expect(person.status, person.body).toBe(200);
      const removed = await putPolicy("", put.json<{ contentHash: string }>().contentHash);
      expect(removed.status, removed.body).toBe(200);
    });

    it("with no rule it may sign off, recorded as the token acting for the owner on both doors", async () => {
      const v1 = await approveOver(pat, "contracts/msa.md");
      expect(v1.status, v1.body).toBe(200);
      const over = await agentApprove(patClient, "contracts/msa.md");
      expect(over.byline).toBe(`Approved by owner laptop (API token) (agent, for ${ownerName})`);
      const found = await tool(patClient, "query_markers", { workspaceId: ws, type: "approval" });
      const mine = (found.items as Array<{ docPath: string; marker: Record<string, unknown> }>).filter(
        (i) => i.docPath === "contracts/msa.md" && String(i.marker.principalId).startsWith("apitoken-"),
      );
      expect(mine).toHaveLength(1);
      expect(mine[0]!.marker.principalKind).toBe("agent");
    });
  });

  describe("5. a stale policy write", () => {
    it("a wrong baseContentHash while the file exists is 412 and leaves the file", async () => {
      const put = await putPolicy("version: 1\nrules: []\n", null);
      expect(put.status, put.body).toBe(200);
      const hash = put.json<{ contentHash: string }>().contentHash;

      const stale = await putPolicy("version: 1\nrules:\n  - actions: { approve: human }\n", "0".repeat(64));
      expect(stale.status, stale.body).toBe(412);
      expect(await policyHash()).toBe(hash);
    });
  });
});
