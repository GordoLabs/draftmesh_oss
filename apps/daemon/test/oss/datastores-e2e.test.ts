// Named datastores end to end on a real `draftmesh start` (provider none, the local owner): an owner
// adds a datastore in Settings → Storage, and POST /v1/workspaces { datastore } lands the new
// workspace on the store derived from it (a file: datastore → its per-workspace slot; temp: → temp:).
// Docker-free.
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { DATASTORE_GONE } from "@draftmesh/server/docs/doc-access-types";
import { startOss } from "../../src/oss/start.js";
import type { OssServerHandle } from "../../src/oss/types.js";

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
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dm-oss-ds-")));
  tempDirs.push(dir);
  return dir;
}

async function boot(cwd: string, env: NodeJS.ProcessEnv = {}): Promise<OssServerHandle> {
  resetTipSnapshotCache();
  const handle = await startOss({ cwd, env, log: () => {}, overrides: { port: 0 } });
  handles.push(handle);
  return handle;
}

afterAll(async () => {
  for (const h of handles.splice(0)) await h.close().catch(() => {});
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

interface Row {
  ws: string;
  path: string;
  storage?: { kind: string; durable: boolean; label: string };
}

describe("creating a workspace on a named datastore", () => {
  const cwd = tempDir();
  const dsDir = tempDir();
  let server: OssServerHandle;
  let token: string;
  const call = (method: string, urlPath: string, body?: unknown): Promise<Reply> =>
    request(server.port, method, urlPath, { token, ...(body !== undefined ? { body } : {}) });

  it("boots", async () => {
    server = await boot(cwd);
    token = server.internalToken;
  });

  it("a file: datastore puts the workspace in its per-workspace slot under that folder", async () => {
    const added = await call("POST", "/v1/instance/datastores", { name: "Archive", store: `file://${dsDir}` });
    expect(added.status, added.body).toBe(201);
    const ds = added.json<{ datastore: { id: string; kind: string } }>().datastore;
    expect(ds.kind).toBe("file");
    expect(added.body).not.toContain(dsDir);

    const created = await call("POST", "/v1/workspaces", { name: "On archive", datastore: ds.id });
    expect(created.status, created.body).toBe(200);
    const row = created.json<Row>();
    expect(row.storage).toMatchObject({ kind: "file", durable: true, label: `managed folder inside "${path.basename(dsDir)}"` });

    const stored = await server.meta.workspaces.get(row.ws);
    expect(stored!.store).toBe(`file://${dsDir}/.draftmesh/workspaces/{id}`);

    const put = await call("PUT", `/v1/workspaces/${row.ws}/docs/archived.md`, { content: "# Archived\n", baseVersionId: "" });
    expect(put.status, put.body).toBe(200);
    const slot = path.join(dsDir, ".draftmesh", "workspaces", row.ws);
    expect(fs.readFileSync(path.join(slot, "archived.md"), "utf8")).toBe("# Archived\n");
    expect(fs.existsSync(path.join(cwd, "archived.md"))).toBe(false);
    expect(fs.existsSync(path.join(cwd, ".draftmesh", "workspaces", row.ws))).toBe(false);

    // Removing the datastore leaves the workspace working (it holds its own store string).
    expect((await call("DELETE", `/v1/instance/datastores/${ds.id}`)).status).toBe(200);
    const read = await call("GET", `/v1/workspaces/${row.ws}/docs/archived.md`);
    expect(read.status, read.body).toBe(200);
    expect(read.body).toContain("# Archived");

    // …but a new workspace can no longer name it.
    const before = (await server.meta.workspaces.list()).length;
    const gone = await call("POST", "/v1/workspaces", { name: "Too late", datastore: ds.id });
    expect(gone.status).toBe(400);
    expect(gone.json()).toMatchObject({ code: "bad_request", detail: DATASTORE_GONE });
    expect((await server.meta.workspaces.list()).length).toBe(before);
  });

  it("a temp: datastore is used as is (it holds many workspaces)", async () => {
    const added = await call("POST", "/v1/instance/datastores", { name: "Scratch", store: "temp:" });
    expect(added.status, added.body).toBe(201);
    const id = added.json<{ datastore: { id: string } }>().datastore.id;
    const created = await call("POST", "/v1/workspaces", { name: "Scratchpad", datastore: id });
    expect(created.status, created.body).toBe(200);
    const row = created.json<Row>();
    expect(row.storage).toMatchObject({ kind: "temp", durable: false });
    expect((await server.meta.workspaces.get(row.ws))!.store).toBe("temp:");
  });

  it("an unknown datastore id is refused and creates no workspace", async () => {
    const before = (await server.meta.workspaces.list()).length;
    const r = await call("POST", "/v1/workspaces", { name: "Nowhere", datastore: "ds-does-not-exist" });
    expect(r.status, r.body).toBe(400);
    expect(r.json()).toMatchObject({ code: "bad_request", detail: DATASTORE_GONE });
    expect((await server.meta.workspaces.list()).length).toBe(before);
    expect((await server.meta.workspaces.list()).some((w) => w.name === "Nowhere")).toBe(false);
  });

  it('"default" (or no datastore) uses the default store', async () => {
    const named = await call("POST", "/v1/workspaces", { name: "Named default", datastore: "default" });
    expect(named.status, named.body).toBe(200);
    const plain = await call("POST", "/v1/workspaces", { name: "Plain" });
    expect(plain.status, plain.body).toBe(200);
    const a = await server.meta.workspaces.get(named.json<Row>().ws);
    const b = await server.meta.workspaces.get(plain.json<Row>().ws);
    expect(a!.store).toBe("file:./.draftmesh/workspaces/{id}");
    expect(b!.store).toBe(a!.store);
  });

  it("GET /v1/instance/datastores lists the default first, then what is left", async () => {
    const r = await call("GET", "/v1/instance/datastores");
    expect(r.status, r.body).toBe(200);
    const body = r.json<{ datastores: Array<{ id: string; name: string; builtin: boolean }>; manageable: boolean }>();
    expect(body.manageable).toBe(true);
    expect(body.datastores.map((d) => d.name)).toEqual(["Default", "Scratch"]);
    expect(body.datastores[0]).toMatchObject({ id: "default", builtin: true });
  });
});

describe("DRAFTMESH_MANAGE_DATASTORES=false", () => {
  it("refuses adding a datastore, but still lists them", async () => {
    const server = await boot(tempDir(), { DRAFTMESH_MANAGE_DATASTORES: "false" });
    const token = server.internalToken;
    const post = await request(server.port, "POST", "/v1/instance/datastores", { token, body: { name: "X", store: "temp:" } });
    expect(post.status, post.body).toBe(409);
    expect(post.json()).toMatchObject({ code: "feature_unavailable" });
    const get = await request(server.port, "GET", "/v1/instance/datastores", { token });
    expect(get.status).toBe(200);
    expect(get.json()).toMatchObject({ manageable: false });
  });
});
