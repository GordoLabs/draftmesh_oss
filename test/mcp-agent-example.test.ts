// examples/mcp-agent: the minimal MCP agent runs against a real in-process self-hosted server
// (startOss, temp: store, provider none). Docker-free. This file lives outside examples/ because
// the vitest config excludes `**/examples/**`.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startOss } from "../apps/daemon/src/oss/start.js";
import type { OssServerHandle } from "../apps/daemon/src/oss/types.js";
import { COMMENT_TEXT, runAgent } from "../examples/mcp-agent/agent.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const exampleDir = path.join(repoRoot, "examples", "mcp-agent");
const agentScript = path.join(exampleDir, "agent.mjs");

interface Reply {
  status: number;
  body: string;
  json<T = Record<string, unknown>>(): T;
}

function request(
  port: number,
  method: string,
  urlPath: string,
  opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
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
          ...opts.headers,
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body, json: <T,>() => JSON.parse(body) as T }));
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

const tempDirs: string[] = [];
const handles: OssServerHandle[] = [];

interface Booted {
  server: OssServerHandle;
  internal: string;
  ws: string;
  wsName: string;
  agentToken: string;
}

/** Boot a server in a fresh folder, take the internal token from discovery, add the agent todo-bot. */
async function bootWithAgent(): Promise<Booted> {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "dm-mcp-agent-"));
  tempDirs.push(cwd);
  const server = await startOss({ cwd, env: { DRAFTMESH_STORE: "temp:" }, log: () => {}, overrides: { port: 0 } });
  handles.push(server);
  const port = server.port;

  const discovery = await request(port, "GET", "/__draftmesh/discovery", { headers: { "sec-fetch-site": "same-origin" } });
  expect(discovery.status).toBe(200);
  const internal = discovery.json<{ token: string }>().token;
  expect(typeof internal).toBe("string");

  const rows = await request(port, "GET", "/v1/workspaces", { token: internal });
  expect(rows.status, rows.body).toBe(200);
  const row = rows.json<Array<{ ws: string; path: string }>>()[0]!;

  // Never echo this response on failure: it carries the raw token.
  const added = await request(port, "POST", "/v1/instance/agents", { token: internal, body: { name: "todo-bot" } });
  expect(added.status).toBe(201);
  const agentToken = added.json<{ token: string }>().token;
  expect(agentToken).toMatch(/^dm_agt_[A-Za-z0-9_-]+$/);

  return { server, internal, ws: row.ws, wsName: row.path, agentToken };
}

async function createDoc(b: Booted, docPath: string, content: string): Promise<void> {
  const created = await request(b.server.port, "PUT", `/v1/workspaces/${b.ws}/docs/${docPath}`, {
    token: b.internal,
    body: { content, baseVersionId: "" },
  });
  expect(created.status, created.body).toBe(200);
}

interface WireMarker {
  type: string;
  /** The quoted text the marker anchors to (a plain string on the /v1 read at HEAD). */
  anchor?: string;
  payload: { text?: string };
  author?: string;
  principalKind?: string;
}

async function readMarkers(b: Booted, docPath: string): Promise<WireMarker[]> {
  const read = await request(b.server.port, "GET", `/v1/workspaces/${b.ws}/docs/${docPath}`, { token: b.internal });
  expect(read.status, read.body).toBe(200);
  return read.json<{ markers: WireMarker[] }>().markers;
}

afterAll(async () => {
  for (const h of handles.splice(0)) await h.close().catch(() => {});
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("examples/mcp-agent against a self-hosted server", () => {
  let main: Booted;

  beforeAll(async () => {
    main = await bootWithAgent();
    await createDoc(main, "plan.md", "# Plan\n- TODO write intro\nDone line\n");
  });

  it("comments once on the one TODO line, as the agent", async () => {
    const result = await runAgent({
      url: `${main.server.publicOrigin}/mcp`,
      token: main.agentToken,
      workspace: main.wsName,
      path: "plan.md",
      log: () => {},
    });
    expect(result).toEqual({ workspaceId: main.ws, path: "plan.md", commented: 1 });

    const comments = (await readMarkers(main, "plan.md")).filter((m) => m.type === "comment");
    expect(comments, JSON.stringify(comments)).toHaveLength(1);
    const marker = comments[0]!;
    expect(marker.anchor).toBe("- TODO write intro");
    expect(marker.principalKind).toBe("agent");
    expect(marker.author).toBe("todo-bot");
    expect(marker.payload.text).toContain("TODO");
    expect(marker.payload.text).toBe(COMMENT_TEXT);
  });

  it("rejects with a wrong token", async () => {
    await expect(
      runAgent({
        url: `${main.server.publicOrigin}/mcp`,
        token: "dm_agt_not-a-real-token",
        workspace: main.wsName,
        path: "plan.md",
        log: () => {},
      }),
    ).rejects.toThrow();
  });

  it("rejects an unknown workspace", async () => {
    await expect(
      runAgent({ url: `${main.server.publicOrigin}/mcp`, token: main.agentToken, workspace: "no-such-workspace", log: () => {} }),
    ).rejects.toThrow(/no-such-workspace/);
  });
});

describe("examples/mcp-agent: workspace by id, path omitted, duplicate lines", () => {
  it("picks the .md document, comments on each distinct TODO line and logs the skipped duplicate", async () => {
    const b = await bootWithAgent();
    await createDoc(b, "todos.md", "# Todos\n\n- TODO first\r\nnot a todo: TODO later\n* TODO second\n- TODO first\nTODOS are not TODO\n");
    const log: string[] = [];
    const result = await runAgent({
      url: `http://127.0.0.1:${b.server.port}/mcp`,
      token: b.agentToken,
      workspace: b.ws,
      log: (line) => log.push(line),
    });
    expect(result).toEqual({ workspaceId: b.ws, path: "todos.md", commented: 2 });
    expect(log.filter((l) => l.startsWith("Skipped a duplicate TODO line"))).toEqual(["Skipped a duplicate TODO line: - TODO first"]);

    const quotes = (await readMarkers(b, "todos.md"))
      .filter((m) => m.type === "comment")
      .map((m) => m.anchor)
      .sort();
    expect(quotes).toEqual(["* TODO second", "- TODO first"]);
  });
});

describe("examples/mcp-agent CLI", () => {
  const run = (env: Record<string, string>, args: string[] = []) =>
    spawnSync(process.execPath, [agentScript, ...args], {
      cwd: exampleDir,
      env: { PATH: process.env.PATH ?? "", ...env },
      encoding: "utf8",
      timeout: 30_000,
    });

  it("without a token prints one line and exits 1", () => {
    const r = run({}, ["ws"]);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
    expect(r.stderr).toContain("DRAFTMESH_AGENT_TOKEN");
  });

  it("on a connection failure prints one line without the token and exits 1", () => {
    const secret = "dm_agt_cli-secret-value-123";
    const r = run({ DRAFTMESH_AGENT_TOKEN: secret, DRAFTMESH_MCP_URL: "http://127.0.0.1:1/mcp" }, ["ws", "plan.md"]);
    expect(r.status).toBe(1);
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
    expect(r.stdout + r.stderr).not.toContain(secret);
  });
});

describe("examples/mcp-agent files", () => {
  const forbiddenHost = new RegExp("[a-z0-9-]+" + "\\.draftmesh" + "\\.com", "i");
  const support = "support@" + "draftmesh" + ".com";

  it("package.json is a private ESM package with the root's MCP SDK spec", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(exampleDir, "package.json"), "utf8")) as Record<string, any>;
    const root = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as Record<string, any>;
    const rootSpec = root.dependencies?.["@modelcontextprotocol/sdk"] ?? root.devDependencies?.["@modelcontextprotocol/sdk"];
    expect(typeof rootSpec).toBe("string");
    expect(pkg).toMatchObject({
      private: true,
      type: "module",
      license: "Apache-2.0",
      scripts: { start: "node agent.mjs" },
      engines: { node: ">=24.11.0" },
      dependencies: { "@modelcontextprotocol/sdk": rootSpec },
    });
  });

  it("no example file names a hosted hostname", () => {
    for (const name of ["package.json", "README.md", "agent.mjs", "agent.d.mts"]) {
      const text = fs.readFileSync(path.join(exampleDir, name), "utf8").split(support).join("");
      expect(forbiddenHost.test(text), name).toBe(false);
    }
  });

  it("only the mcp-agent example remains", () => {
    expect(fs.readdirSync(path.join(repoRoot, "examples"))).toEqual(["mcp-agent"]);
  });
});
