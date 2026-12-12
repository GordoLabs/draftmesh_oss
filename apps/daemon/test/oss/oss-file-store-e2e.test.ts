// Phase 3 host-wiring (p3-interfaces §10, §11): a bare `draftmesh start` serves the folder's real .md files
// (file:.), new workspaces land in their own invisible slot (.draftmesh/workspaces/<id>/), every row carries
// its non-secret storage fact, and config stores are validated before the server listens. Docker-free.
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { TEMPORARY_STORE_WARNING } from "../../src/oss/compose-oss-host.js";
import { startOss } from "../../src/oss/start.js";
import { tempStoreBase } from "../../src/oss/store-url.js";
import { ConfigError, type OssServerHandle } from "../../src/oss/types.js";

interface Reply {
  status: number;
  body: string;
  json<T = Record<string, unknown>>(): T;
}

function request(port: number, method: string, urlPath: string, opts: { token: string; body?: unknown }): Promise<Reply> {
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
          authorization: `Bearer ${opts.token}`,
          ...(payload !== undefined
            ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) }
            : {}),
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

function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dm-oss-file-")));
  tempDirs.push(dir);
  return dir;
}

async function boot(cwd: string, env: NodeJS.ProcessEnv = {}, log: string[] = []): Promise<OssServerHandle> {
  resetTipSnapshotCache();
  const handle = await startOss({ cwd, env, log: (line) => log.push(line), overrides: { port: 0 } });
  handles.push(handle);
  return handle;
}

interface Row {
  ws: string;
  path: string;
  storage?: { kind: string; durable: boolean; label: string };
}

async function rows(h: OssServerHandle): Promise<Row[]> {
  const r = await request(h.port, "GET", "/v1/workspaces", { token: h.internalToken });
  expect(r.status, r.body).toBe(200);
  return r.json<Row[]>();
}

async function docPaths(h: OssServerHandle, ws: string): Promise<string[]> {
  const r = await request(h.port, "GET", `/v1/workspaces/${ws}/docs`, { token: h.internalToken });
  expect(r.status, r.body).toBe(200);
  return JSON.stringify(r.json()).match(/[A-Za-z0-9_./-]+\.md/g) ?? [];
}

/** No absolute path, query string or credential ever reaches a label. */
function expectSafeLabel(label: string, cwd: string): void {
  expect(label).not.toContain(cwd);
  expect(label).not.toContain(os.tmpdir());
  expect(label).not.toMatch(/[?@]/);
  expect(label.startsWith("/")).toBe(false);
}

/** Open a WebSocket to /v1/events the way the SPA does (subprotocol `bearer, <token>`). */
function openEvents(port: number, token: string): Promise<{ socket: Duplex; head: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: "/v1/events",
      headers: {
        host: `127.0.0.1:${port}`,
        origin: `http://127.0.0.1:${port}`,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": randomBytes(16).toString("base64"),
        "sec-websocket-protocol": `bearer, ${token}`,
      },
    });
    req.on("upgrade", (_res, socket, head) => resolve({ socket, head }));
    req.on("response", (res) => reject(new Error(`upgrade refused: ${res.statusCode}`)));
    req.on("error", reject);
    req.end();
  });
}

/** Every unmasked text frame's JSON, as it arrives. */
function collectEvents(socket: Duplex, head: Buffer): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  let buf = Buffer.from(head);
  const drain = (): void => {
    for (;;) {
      if (buf.length < 2) return;
      const opcode = buf[0]! & 0x0f;
      let len = buf[1]! & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      if (buf.length < offset + len) return;
      const data = buf.subarray(offset, offset + len);
      buf = buf.subarray(offset + len);
      if (opcode === 0x1) events.push(JSON.parse(data.toString("utf8")) as Record<string, unknown>);
    }
  };
  socket.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    drain();
  });
  drain();
  return events;
}

afterAll(async () => {
  for (const h of handles.splice(0)) await h.close().catch(() => {});
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("draftmesh start on file:. (the default)", () => {
  const cwd = tempDir();
  let server: OssServerHandle;
  let ws: string;
  let token: string;
  const log: string[] = [];

  it("lists one workspace named after the folder, stored durably in it", async () => {
    server = await boot(cwd, {}, log);
    token = server.internalToken;
    const listed = await rows(server);
    expect(listed).toHaveLength(1);
    const row = listed[0]!;
    expect(row.path).toBe(path.basename(cwd));
    expect(row.storage).toMatchObject({ kind: "file", durable: true });
    expect(row.storage!.label).toBe(`local folder "${path.basename(cwd)}"`);
    expectSafeLabel(row.storage!.label, cwd);
    ws = row.ws;
    expect(log).toContain(`Workspace "${path.basename(cwd)}": local folder "${path.basename(cwd)}"`);
    expect(log).not.toContain(TEMPORARY_STORE_WARNING);
  });

  it("writes a saved document, comment marker included, as the real file in the folder", async () => {
    const created = await request(server.port, "PUT", `/v1/workspaces/${ws}/docs/notes.md`, {
      token,
      body: { content: "# Notes\n\nFirst line.\n", baseVersionId: "" },
    });
    expect(created.status, created.body).toBe(200);
    const base = created.json<{ versionId: string }>().versionId;
    const added = await request(server.port, "POST", `/v1/workspaces/${ws}/docs/notes.md/markers`, {
      token,
      body: {
        type: "comment",
        payload: { text: "Is this right?" },
        anchor: { quote: "First line.", spliceByteOffset: 0 },
        baseVersionId: base,
      },
    });
    expect(added.status, added.body).toBe(200);

    const read = await request(server.port, "GET", `/v1/workspaces/${ws}/docs/notes.md`, { token });
    expect(read.status, read.body).toBe(200);
    const content = read.json<{ content: string }>().content;
    expect(content).toContain("Is this right?");
    const onDisk = fs.readFileSync(path.join(cwd, "notes.md"), "utf8");
    expect(onDisk).toBe(content);

    const history = await request(server.port, "GET", `/v1/workspaces/${ws}/docs/notes.md/history`, { token });
    expect(history.status, history.body).toBe(200);
    expect(history.json<{ items: unknown[] }>().items.length).toBeGreaterThanOrEqual(2);
  });

  it("keeps the document and its history across a restart", async () => {
    await server.close();
    server = await boot(cwd);
    token = server.internalToken;
    expect((await rows(server)).map((r) => r.ws)).toEqual([ws]);
    const read = await request(server.port, "GET", `/v1/workspaces/${ws}/docs/notes.md`, { token });
    expect(read.status, read.body).toBe(200);
    expect(read.json<{ content: string }>().content).toContain("Is this right?");
    const history = await request(server.port, "GET", `/v1/workspaces/${ws}/docs/notes.md/history`, { token });
    expect(history.status, history.body).toBe(200);
    expect(history.json<{ items: unknown[] }>().items.length).toBeGreaterThanOrEqual(2);
  });

  it("a created workspace lands in its own invisible slot, not in the first workspace", async () => {
    const created = await request(server.port, "POST", "/v1/workspaces", { token, body: { name: "Second" } });
    expect(created.status, created.body).toBe(200);
    const second = created.json<Row>();
    expect(second.storage).toMatchObject({ kind: "file", durable: true });
    expect(second.storage!.label).toBe(`managed folder inside "${path.basename(cwd)}"`);
    expectSafeLabel(second.storage!.label, cwd);

    const put = await request(server.port, "PUT", `/v1/workspaces/${second.ws}/docs/second-only.md`, {
      token,
      body: { content: "# Second\n", baseVersionId: "" },
    });
    expect(put.status, put.body).toBe(200);
    const slot = path.join(cwd, ".draftmesh", "workspaces", second.ws);
    expect(fs.readFileSync(path.join(slot, "second-only.md"), "utf8")).toBe("# Second\n");
    expect(fs.existsSync(path.join(cwd, "second-only.md"))).toBe(false);

    expect(await docPaths(server, ws)).not.toContain("second-only.md");
    expect(await docPaths(server, ws)).toContain("notes.md");
    expect(await docPaths(server, second.ws)).toContain("second-only.md");
    expect(await docPaths(server, second.ws)).not.toContain("notes.md");
  });
});

describe("outside edits on file:.", () => {
  it("a file written into the folder reaches /v1/events as file.changed + paths.changed", async (ctx) => {
    const cwd = tempDir();
    fs.writeFileSync(path.join(cwd, "pre.md"), "# Pre\n");
    const h = await boot(cwd);
    const [row] = await rows(h);
    // Adoption of outside edits needs the fs store's default scanner (fs-adopt, A9); without it the
    // folder is written, never read, and there is no outside commit to broadcast.
    if (!(await docPaths(h, row!.ws)).includes("pre.md")) ctx.skip();

    const { socket, head } = await openEvents(h.port, h.internalToken);
    try {
      const events = collectEvents(socket, head);
      fs.writeFileSync(path.join(cwd, "outside.md"), "# Outside\n");
      const deadline = Date.now() + 8000;
      const seen = (): boolean =>
        events.some((e) => e.type === "workspace.file.changed" && e.ws === row!.ws && e.path === "outside.md") &&
        events.some((e) => e.type === "workspace.paths.changed" && e.ws === row!.ws);
      while (!seen() && Date.now() < deadline) {
        // A read is a head-dependent refresh point too, should the watcher be slow on this platform.
        await docPaths(h, row!.ws);
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(seen(), JSON.stringify(events)).toBe(true);
      const changed = events.find((e) => e.type === "workspace.file.changed" && e.path === "outside.md")!;
      expect(typeof changed.versionId).toBe("string");
    } finally {
      socket.destroy();
    }
  }, 15_000);
});

describe("a save onto a folder file DraftMesh will not overwrite unchecked", () => {
  it("is refused as path_refused naming the file (never the retryable rate_limited), and nothing is written", async (ctx) => {
    const cwd = tempDir();
    const outside = tempDir();
    fs.writeFileSync(path.join(cwd, "pre.md"), "# Pre\n");
    fs.writeFileSync(path.join(outside, "real.md"), "outside bytes\n");
    fs.symlinkSync(path.join(outside, "real.md"), path.join(cwd, "link.md"));
    const h = await boot(cwd);
    const [row] = await rows(h);
    // The pre-commit check needs the fs store's default scanner (without it the folder is never read).
    if (!(await docPaths(h, row!.ws)).includes("pre.md")) ctx.skip();

    const saved = await request(h.port, "PUT", `/v1/workspaces/${row!.ws}/docs/link.md`, {
      token: h.internalToken,
      body: { content: "# Mine\n", baseVersionId: "" },
    });
    expect(saved.status, saved.body).toBe(400);
    const body = saved.json<{ code?: string; error?: { code?: string; detail?: string }; detail?: string }>();
    expect(JSON.stringify(body)).toContain("path_refused");
    expect(JSON.stringify(body)).toContain("link.md");
    expect(JSON.stringify(body)).toContain("symbolic link");
    expect(JSON.stringify(body)).not.toContain("rate_limited");
    expect(fs.readFileSync(path.join(outside, "real.md"), "utf8")).toBe("outside bytes\n");
  });
});

describe("DRAFTMESH_STORE=temp: keeps the Phase 2 behaviour", () => {
  it("the row is not durable and the warning line is logged", async () => {
    const cwd = tempDir();
    const log: string[] = [];
    const h = await boot(cwd, { DRAFTMESH_STORE: "temp:" }, log);
    const [row] = await rows(h);
    expect(row!.storage).toStrictEqual({ kind: "temp", durable: false, label: "temporary memory store" });
    expect(log).toContain(TEMPORARY_STORE_WARNING);
    expect(fs.readdirSync(cwd).filter((f) => f.endsWith(".md"))).toEqual([]);
  });
});

describe("config stores", () => {
  it("lists a file: and a temp:/path workspace with their own durability", async () => {
    const cwd = tempDir();
    const rand = `e2e-${Math.random().toString(36).slice(2, 10)}`;
    tempDirs.push(path.join(tempStoreBase(), rand));
    fs.writeFileSync(
      path.join(cwd, "draftmesh.config.yml"),
      ["workspaces:", '  a: { store: "file:./a" }', `  b: { store: "temp:/${rand}" }`, ""].join("\n"),
    );
    const log: string[] = [];
    const h = await boot(cwd, {}, log);
    const byName = Object.fromEntries((await rows(h)).map((r) => [r.path, r]));
    expect(byName["a"]!.storage).toStrictEqual({ kind: "file", durable: true, label: 'local folder "a"' });
    expect(byName["b"]!.storage).toStrictEqual({ kind: "temp", durable: false, label: "temporary folder" });
    expectSafeLabel(byName["b"]!.storage!.label, cwd);
    expect(log).toContain(`Workspace "b": temporary folder`);
    expect(log).toContain(TEMPORARY_STORE_WARNING);
  });

  it("two workspaces on the same folder refuse to start before listening", async () => {
    const cwd = tempDir();
    fs.writeFileSync(
      path.join(cwd, "draftmesh.config.yml"),
      ["workspaces:", '  a: { store: "file:./same" }', '  b: { store: "file:./same" }', ""].join("\n"),
    );
    const log: string[] = [];
    const err = await boot(cwd, {}, log).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect(log.some((l) => l.startsWith("DraftMesh is running"))).toBe(false);
    expect(fs.existsSync(path.join(cwd, ".draftmesh", "meta.db"))).toBe(false);
  });
});
