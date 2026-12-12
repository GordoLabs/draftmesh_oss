// Phase 3 done-when, end to end (p3-interfaces §13): a workspace on a real
// self-hosted server leaves through `draftmesh ws export` and comes back in
// through `draftmesh ws import` — into a memory store and into a temp folder
// store — byte-identical. `startOss` boots with a config file declaring three
// workspaces on three stores; the documents are written over HTTP (a marker
// and a png included); the CLI verbs run with a personal API token minted by
// POST /v1/instance/tokens. Docker-free.
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { openWorkspaceArchive } from "@draftmesh/engine/export/workspace-archive";
import type { WorkspaceExportManifest } from "@draftmesh/engine/export/workspace-archive";
import { runWorkspaceArchive } from "../../src/cli/workspace-archive.js";
import type { WorkspaceArchiveSeams } from "../../src/cli/workspace-archive.js";
import { startOss } from "../../src/oss/start.js";
import { tempStoreBase } from "../../src/oss/store-url.js";
import type { OssServerHandle } from "../../src/oss/types.js";

interface Reply {
  status: number;
  body: Buffer;
  text(): string;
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
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            body,
            text: () => body.toString("utf8"),
            json: <T,>() => JSON.parse(body.toString("utf8")) as T,
          });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

/** A PNG the sniffer accepts, then bytes with 0x00 and 0xff. */
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82, 0xff, 0x00, 0xff, 0xfe,
]);

type Entry = [path: string, bytes: Buffer];

/** Every file of a workspace zip (manifest excluded), sorted by path, plus the manifest. */
async function readZip(bytes: Buffer): Promise<{ manifest: WorkspaceExportManifest; entries: Entry[] }> {
  const opened = await openWorkspaceArchive(
    { size: bytes.byteLength, read: async (at, len) => bytes.subarray(at, Math.min(bytes.byteLength, at + len)) },
    { maxEntryBytes: () => 5_000_000, maxTotalBytes: 64 * 1024 * 1024 },
  );
  if (!opened.ok) throw new Error(`not a workspace zip: ${opened.error}`);
  expect(opened.value.skipped).toEqual([]);
  if (opened.value.manifest === null) throw new Error("the zip has no manifest");
  const entries: Entry[] = [];
  for (const f of opened.value.files) {
    const data = await opened.value.read(f.path);
    if (data === null) throw new Error(`corrupt entry ${f.path}`);
    entries.push([f.path, Buffer.from(data)]);
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return { manifest: opened.value.manifest, entries };
}

function withoutIdentity(m: WorkspaceExportManifest) {
  const { workspaceId: _w, workspaceName: _n, versionId: _v, exportedAt: _e, ...rest } = m;
  return rest;
}

/** null when equal; else the first differing path and byte offset. */
function firstDifference(expected: Entry[], actual: Entry[]): string | null {
  for (let i = 0; i < Math.max(expected.length, actual.length); i++) {
    const e = expected[i];
    const a = actual[i];
    if (e === undefined || a === undefined || e[0] !== a[0]) return `path #${i}: expected ${e?.[0]}, got ${a?.[0]}`;
    if (e[1].equals(a[1])) continue;
    let at = 0;
    while (at < e[1].length && at < a[1].length && e[1][at] === a[1][at]) at++;
    return `bytes of ${e[0]} differ at offset ${at}`;
  }
  return null;
}

describe("draftmesh ws export / ws import across stores on a running OSS host", () => {
  let cwd: string;
  let tmpRel: string;
  let server: OssServerHandle;
  let port: number;
  let internal: string;
  let pat: string;
  const ids: Record<string, string> = {};
  const cliLogs: string[] = [];
  const cliWarns: string[] = [];

  const seams = (): WorkspaceArchiveSeams => ({
    target: { origin: `http://127.0.0.1:${port}`, token: pat, source: "flag" },
    fetch: (url, init) => fetch(url, init),
    agentName: "Portability CLI",
    log: (m) => cliLogs.push(m),
    warn: (m) => cliWarns.push(m),
  });

  const exportOverHttp = async (ws: string): Promise<Buffer> => {
    const r = await request(port, "GET", `/v1/workspaces/${ws}/export?format=zip`, { token: pat });
    expect(r.status, r.text()).toBe(200);
    return r.body;
  };

  beforeAll(async () => {
    resetTipSnapshotCache();
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "dm-oss-cli-portability-"));
    tmpRel = `cli-${ulid().toLowerCase()}`;
    fs.writeFileSync(
      path.join(cwd, "draftmesh.config.yml"),
      [
        "workspaces:",
        "  fsws:",
        "    store: file:./fsws",
        "  memws:",
        "    store: \"temp:\"",
        "  tmpws:",
        `    store: temp:/${tmpRel}`,
        "",
      ].join("\n"),
    );
    server = await startOss({ cwd, env: {}, log: () => {}, overrides: { port: 0 } });
    port = server.port;
    internal = server.internalToken;

    const rows = await request(port, "GET", "/v1/workspaces", { token: internal });
    expect(rows.status, rows.text()).toBe(200);
    for (const row of rows.json<Array<{ ws: string; path: string }>>()) ids[row.path] = row.ws;
    expect(Object.keys(ids).sort()).toEqual(["fsws", "memws", "tmpws"]);

    const minted = await request(port, "POST", "/v1/instance/tokens", { token: internal, body: { name: "portability" } });
    expect(minted.status, minted.text()).toBe(201);
    pat = minted.json<{ rawToken: string }>().rawToken;
    expect(pat.startsWith("dm_")).toBe(true);
  }, 60_000);

  afterAll(async () => {
    await server?.close().catch(() => {});
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(path.join(tempStoreBase(), tmpRel), { recursive: true, force: true });
  });

  it("seeds fsws over HTTP: documents, a comment marker and a png", async () => {
    const ws = ids.fsws!;
    const put = async (p: string, body: Record<string, unknown>) => {
      const r = await request(port, "PUT", `/v1/workspaces/${ws}/docs/${p.split("/").map(encodeURIComponent).join("/")}`, { token: pat, body });
      expect(r.status, `${p}: ${r.text()}`).toBe(200);
      return r.json<{ versionId: string }>().versionId;
    };
    const plan = await put("notes/plan.md", { content: "# Plan\n\nShip the export first.\n", baseVersionId: "" });
    await put("README.md", { content: "# Portable\n\nCRLF next.\r\nAnd a café ☕.\n", baseVersionId: "" });
    await put("deep/a/b/c.md", { content: "# Deep\n", baseVersionId: "" });
    await put("img/pic.png", { contentBase64: PNG.toString("base64"), baseVersionId: "" });
    const marker = await request(port, "POST", `/v1/workspaces/${ws}/docs/notes/plan.md/markers`, {
      token: pat,
      body: {
        type: "comment",
        payload: { text: "Is this still the order?" },
        anchor: { quote: "Ship the export first.", spliceByteOffset: 0 },
        baseVersionId: plan,
      },
    });
    expect(marker.status, marker.text()).toBe(200);
  });

  it("ws export fsws writes a zip whose files match the folder on disk byte for byte", async () => {
    const zip = path.join(cwd, "fsws.zip");
    const result = await runWorkspaceArchive(["ws", "export", ids.fsws!, "--out", zip], seams());
    expect(result.exitCode, cliWarns.join("\n")).toBe(0);
    const { manifest, entries } = await readZip(fs.readFileSync(zip));
    expect(manifest.workspaceId).toBe(ids.fsws);
    expect(entries.map((e) => e[0])).toEqual(["README.md", "deep/a/b/c.md", "img/pic.png", "notes/plan.md"]);
    expect(entries.find((e) => e[0] === "notes/plan.md")![1].toString("utf8")).toContain('"type":"comment"');
    expect(entries.find((e) => e[0] === "img/pic.png")![1].equals(PNG)).toBe(true);
    for (const [p, bytes] of entries) {
      const onDisk = fs.readFileSync(path.join(cwd, "fsws", ...p.split("/")));
      expect(onDisk.equals(bytes), `${p} on disk under <cwd>/fsws`).toBe(true);
    }
  });

  for (const target of ["memws", "tmpws"] as const) {
    it(`ws import ${target} --from the zip, then its export equals fsws's (§13)`, async () => {
      const zip = path.join(cwd, "fsws.zip");
      const source = await readZip(fs.readFileSync(zip));
      const result = await runWorkspaceArchive(["ws", "import", ids[target]!, "--from", zip, "--json"], seams());
      expect(result.exitCode, cliWarns.join("\n")).toBe(0);
      const answer = JSON.parse(cliLogs[cliLogs.length - 1]!) as { versionId: string; imported: string[]; skipped: unknown[] };
      expect(answer.skipped).toEqual([]);
      expect(answer.imported).toEqual(source.entries.map((e) => e[0]));

      const back = await readZip(await exportOverHttp(ids[target]!));
      const diff = firstDifference(source.entries, back.entries);
      expect(diff, `${target}: re-export differs from fsws's export — ${diff}`).toBeNull();
      expect(back.manifest.versionId).toBe(answer.versionId);
      expect(back.manifest.workspaceId).toBe(ids[target]);
      expect(withoutIdentity(back.manifest)).toEqual(withoutIdentity(source.manifest));

      // The import is ONE version: every imported file's history is exactly one entry, and it is the
      // version the import answered — so a single commit wrote them all.
      for (const p of answer.imported) {
        if (p.endsWith(".png")) continue; // images are not documents: no /history
        const history = await request(port, "GET", `/v1/workspaces/${ids[target]}/docs/${p}/history`, { token: pat });
        expect(history.status, `${p}: ${history.text()}`).toBe(200);
        const items = history.json<{ items: Array<{ versionId: string }> }>().items;
        expect(items.map((i) => i.versionId), `${p} history`).toEqual([answer.versionId]);
      }

      // The marker reads back on the target.
      const read = await request(port, "GET", `/v1/workspaces/${ids[target]}/docs/notes/plan.md`, { token: pat });
      const markers = read.json<{ markers: Array<{ type: string; payload: { text?: string } }> }>().markers;
      expect(markers.map((m) => [m.type, m.payload.text])).toEqual([["comment", "Is this still the order?"]]);
    }, 60_000);
  }

  it("the temp folder store holds the imported files on disk", () => {
    const root = path.join(tempStoreBase(), tmpRel);
    expect(fs.readFileSync(path.join(root, "img", "pic.png")).equals(PNG)).toBe(true);
    expect(fs.readFileSync(path.join(root, "notes", "plan.md"), "utf8")).toContain('"type":"comment"');
  });
});
