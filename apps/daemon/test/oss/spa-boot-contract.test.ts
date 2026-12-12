// The web SPA's boot sequence (web-api-deps §2a) against a real `draftmesh start` server under
// provider none: every call answers what the SPA's parsers accept, the "absent" seams stay
// absent, and the live-events socket delivers a save.
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { Duplex } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
// Test-only import of the web client's own compatibility rule.
import { isCompatibleApiVersion } from "../../../web/src/connection/api-version.js";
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

/** Resolves with the first text frame's JSON matching `pick` (server frames are unmasked). */
function nextEvent(
  socket: Duplex,
  head: Buffer,
  pick: (event: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.from(head);
    const timer = setTimeout(() => reject(new Error("no matching event within 5s")), 5000);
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
        if (opcode === 0x1) {
          const event = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
          if (pick(event)) {
            clearTimeout(timer);
            socket.off("data", onData);
            resolve(event);
            return;
          }
        }
      }
    };
    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk]);
      drain();
    };
    socket.on("data", onData);
    drain();
  });
}

describe("SPA boot contract (provider none)", () => {
  let cwd: string;
  let server: OssServerHandle;
  let port: number;
  let token: string;

  beforeAll(async () => {
    resetTipSnapshotCache();
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "dm-oss-spa-"));
    server = await startOss({ cwd, env: { DRAFTMESH_STORE: "temp:" }, log: () => {}, overrides: { port: 0 } });
    port = server.port;
  });

  afterAll(async () => {
    await server?.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("1. discovery: {port, token, sameOrigin: true}", async () => {
    const r = await request(port, "GET", "/__draftmesh/discovery", { headers: { "sec-fetch-site": "same-origin" } });
    expect(r.status).toBe(200);
    const body = r.json<{ port: unknown; token: unknown; sameOrigin: unknown }>();
    expect(body.port).toBe(port);
    expect(typeof body.token).toBe("string");
    expect((body.token as string).length).toBeGreaterThan(0);
    expect(body.sameOrigin).toBe(true);
    token = body.token as string;
  });

  it("2. /v1/info: version, engine object, a compatible apiVersion, deviceId", async () => {
    const r = await request(port, "GET", "/v1/info", { token });
    expect(r.status).toBe(200);
    const info = r.json<{ version: unknown; engine: unknown; apiVersion: unknown; deviceId: unknown }>();
    expect(typeof info.version).toBe("string");
    expect(typeof info.engine).toBe("object");
    expect(info.engine).not.toBeNull();
    expect(Array.isArray(info.engine)).toBe(false);
    expect(typeof info.apiVersion).toBe("string");
    expect(isCompatibleApiVersion(info.apiVersion as string)).toBe(true);
    expect(typeof info.deviceId).toBe("string");
  });

  it("3. /v1/workspaces: a raw array of rows parseWorkspaceList accepts", async () => {
    const r = await request(port, "GET", "/v1/workspaces", { token });
    expect(r.status).toBe(200);
    const rows = r.json<unknown>();
    expect(Array.isArray(rows)).toBe(true);
    expect((rows as unknown[]).length).toBe(1);
    for (const row of rows as Array<Record<string, unknown>>) {
      expect(typeof row.ws).toBe("string");
      expect(typeof row.path).toBe("string");
      expect(["local_only", "signing_in", "synced"]).toContain(row.state);
      expect(typeof row.syncEnabled).toBe("boolean");
      expect(typeof row.preexistingGitDetected).toBe("boolean");
      expect(typeof row.writesNotice).toBe("string");
      expect((row.writesNotice as string).length).toBeGreaterThan(0);
      if (row.availability !== undefined) expect(["available", "attaching", "unavailable"]).toContain(row.availability);
      if (row.cloudWorkspaceId !== undefined) expect(typeof row.cloudWorkspaceId).toBe("string");
    }
  });

  it("4. /v1/identity: {principalId, displayName, email, principalKind}", async () => {
    const r = await request(port, "GET", "/v1/identity", { token });
    expect(r.status).toBe(200);
    const id = r.json<{ principalId: unknown; displayName: unknown; email: unknown; principalKind: unknown }>();
    expect(typeof id.principalId).toBe("string");
    expect((id.principalId as string).length).toBeGreaterThan(0);
    expect(typeof id.displayName).toBe("string");
    expect(id.email === null || typeof id.email === "string").toBe(true);
    expect(["user", "service_account", "agent"]).toContain(id.principalKind);
  });

  it("5. /v1/auth/me → 404 (the SPA's local status)", async () => {
    const r = await request(port, "GET", "/v1/auth/me");
    expect(r.status).toBe(404);
  });

  it("removed features are unknown routes, not 501: /v1/admin, /v1/billing and /v1/org-requests answer 404", async () => {
    for (const path of ["/v1/admin/capabilities", "/v1/billing/status", "/v1/org-requests/mine", "/v1/groups"]) {
      const r = await request(port, "GET", path, { token });
      expect(r.status, path).toBe(404);
    }
  });

  it("POST /v1/diagnostics/events is not a server error", async () => {
    const r = await request(port, "POST", "/v1/diagnostics/events", {
      token,
      body: { events: [{ name: "spa.boot", at: new Date().toISOString() }] },
    });
    expect(r.status).toBeLessThan(500);
  });

  it("6-8. docs list, read, and a save that arrives on the /v1/events socket", async () => {
    const rows = (await request(port, "GET", "/v1/workspaces", { token })).json<Array<{ ws: string }>>();
    const ws = rows[0]!.ws;

    const { socket, head } = await openEvents(port, token);
    try {
      const changed = nextEvent(
        socket,
        head,
        (e) => e.type === "workspace.file.changed" && e.ws === ws && e.path === "boot.md",
      );
      const pathsChanged = nextEvent(socket, Buffer.alloc(0), (e) => e.type === "workspace.paths.changed" && e.ws === ws);

      const saved = await request(port, "PUT", `/v1/workspaces/${ws}/docs/boot.md`, {
        token,
        body: { content: "# Boot\n", baseVersionId: "" },
      });
      expect(saved.status, saved.body).toBe(200);
      const versionId = saved.json<{ versionId: string }>().versionId;

      const event = await changed;
      expect(event.versionId).toBe(versionId);
      await pathsChanged;

      const list = await request(port, "GET", `/v1/workspaces/${ws}/docs`, { token });
      expect(list.status).toBe(200);
      const docs = list.json<{ docs: Array<{ path: string; byteSize: unknown; modifiedAt: unknown }>; nextCursor: unknown }>();
      expect(docs.docs.map((d) => d.path)).toContain("boot.md");
      expect(docs.nextCursor === null || typeof docs.nextCursor === "string").toBe(true);

      const read = await request(port, "GET", `/v1/workspaces/${ws}/docs/boot.md`, { token });
      expect(read.status).toBe(200);
      expect(read.json()).toMatchObject({ path: "boot.md", content: "# Boot\n", markers: [], versionId });
    } finally {
      socket.destroy();
    }
  });
});
