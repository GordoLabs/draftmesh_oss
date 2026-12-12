import * as http from "node:http";
import * as net from "node:net";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { startDaemonHost } from "../../apps/daemon/src/host/host.js";

function stubInner(): http.RequestListener {
  return (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("inner-reached");
  };
}

async function makeTempDir(): Promise<string> {
  return fs.promises.mkdtemp(path.join(os.tmpdir(), "host-test-"));
}

// Send an HTTP request using the http module so chunked encoding is handled automatically.
function httpRequest(opts: {
  port: number;
  method: string;
  path: string;
  headers: Record<string, string>;
}): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => { body += chunk.toString(); });
        res.on("end", () => resolve({ statusCode: res.statusCode ?? 0, body }));
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    req.end();
  });
}

interface HostFixture {
  server: http.Server;
  port: number;
  token: string;
  base: string;
  close: () => Promise<void>;
}

async function startFixture(): Promise<HostFixture> {
  const result = await startDaemonHost({ inner: stubInner() });
  return { ...result, base: `http://127.0.0.1:${result.port}` };
}

async function startFixtureWithOrigins(origins: string[]): Promise<HostFixture> {
  const result = await startDaemonHost({ inner: stubInner(), allowedOrigins: origins });
  return { ...result, base: `http://127.0.0.1:${result.port}` };
}

describe("HOST-001: Daemon Host", () => {
  let fixture: HostFixture;

  beforeEach(async () => {
    fixture = await startFixture();
  });

  afterEach(async () => {
    await fixture.close();
  });

  describe("Happy path / discovery", () => {
    it("binds to 127.0.0.1 on a numeric port", () => {
      const addr = fixture.server.address();
      expect(addr).not.toBeNull();
      expect(typeof addr).toBe("object");
      const info = addr as net.AddressInfo;
      expect(info.address).toBe("127.0.0.1");
      expect(typeof info.port).toBe("number");
      expect(info.port).toBeGreaterThan(0);
    });

    it("serves the same-origin discovery payload from memory, never to a foreign bearer", async () => {
      const served = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/__draftmesh/discovery",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" },
      });
      expect(served.statusCode).toBe(200);
      const parsed = JSON.parse(served.body) as Record<string, unknown>;
      expect(parsed).toMatchObject({ port: fixture.port, token: fixture.token, sameOrigin: true });
      expect(typeof parsed["apiVersion"]).toBe("string");

      // A presented bearer must already be the owner token: a foreign or
      // malformed credential never trades up to it.
      for (const authorization of [
        "Bearer not-the-owner-token",
        "Bearer",
        "bearer plausible-token",
        "Token plausible-token",
      ]) {
        const refused = await httpRequest({
          port: fixture.port,
          method: "GET",
          path: "/__draftmesh/discovery",
          headers: { Host: "127.0.0.1", Authorization: authorization, "Sec-Fetch-Site": "same-origin" },
        });
        expect(refused.statusCode, authorization).toBe(403);
        expect(refused.body).not.toContain(fixture.token);
      }
    });

    it("GET /v1/health returns 200 with apiVersion without a token", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/v1/health",
        headers: { Host: "127.0.0.1" },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body) as Record<string, unknown>;
      expect(body["ok"]).toBe(true);
      expect(typeof body["apiVersion"]).toBe("string");
      // A test build bakes no DRAFTMESH_BUILD_COMMIT, so the field the ops
      // worker's health poll reads (#897) is absent here, never a placeholder.
      expect(body["buildCommit"]).toBeUndefined();
      expect(Object.keys(body).sort()).toEqual(["apiVersion", "ok"]);
    });
  });

  describe("Token boundary", () => {
    it("returns 401 with no token on a protected route", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/v1/workspaces/x/docs",
        headers: { Host: "127.0.0.1" },
      });
      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.body) as Record<string, unknown>;
      expect(body["code"]).toBe("unauthorized");
    });

    it("returns 401 with wrong token on a protected route", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/v1/workspaces/x/docs",
        headers: { Host: "127.0.0.1", Authorization: "Bearer wrong-token-value" },
      });
      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.body) as Record<string, unknown>;
      expect(body["code"]).toBe("unauthorized");
    });

    it("returns 401 for a same-character-length token with a different UTF-8 byte length", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/v1/workspaces/x/docs",
        headers: {
          Host: "127.0.0.1",
          Authorization: `Bearer ${"é".repeat(fixture.token.length)}`,
        },
      });
      expect(res.statusCode).toBe(401);
      expect(JSON.parse(res.body)).toMatchObject({ code: "unauthorized" });
    });

    it("does not reach the inner listener on a bad token (body is not inner-reached)", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/v1/workspaces/x/docs",
        headers: { Host: "127.0.0.1", Authorization: "Bearer wrong-token-value" },
      });
      expect(res.body).not.toBe("inner-reached");
      expect(res.statusCode).toBe(401);
    });

    it("reaches the inner listener with the correct token", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/v1/workspaces/x/docs",
        headers: { Host: "127.0.0.1", Authorization: `Bearer ${fixture.token}` },
      });
      expect(res.body).toBe("inner-reached");
      expect(res.statusCode).toBe(200);
    });

    it("rejects a Bearer header with an empty token value (401)", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/v1/workspaces/x/docs",
        headers: { Host: "127.0.0.1", Authorization: "Bearer " },
      });
      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.body) as Record<string, unknown>;
      expect(body["code"]).toBe("unauthorized");
    });

    it("rejects a lowercase bearer scheme (401)", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/v1/workspaces/x/docs",
        headers: { Host: "127.0.0.1", Authorization: "bearer goodlookingbutlowercase" },
      });
      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.body) as Record<string, unknown>;
      expect(body["code"]).toBe("unauthorized");
    });

    it("rejects a wrong Authorization scheme (401)", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/v1/workspaces/x/docs",
        headers: { Host: "127.0.0.1", Authorization: "Token abc" },
      });
      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.body) as Record<string, unknown>;
      expect(body["code"]).toBe("unauthorized");
    });
  });

  describe("Origin/Host rebinding defense", () => {
    it("refuses requests with a foreign Origin (403)", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/v1/workspaces/x/docs",
        headers: {
          Host: "127.0.0.1",
          Origin: "http://evil.com",
          Authorization: `Bearer ${fixture.token}`,
        },
      });
      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body) as Record<string, unknown>;
      expect(body["code"]).toBe("forbidden");
    });

    it("refuses requests with a non-loopback Host header (403)", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/v1/workspaces/x/docs",
        headers: {
          Host: "evil.com",
          Authorization: `Bearer ${fixture.token}`,
        },
      });
      expect(res.statusCode).toBe(403);
    });

    it("allows requests with loopback Host and no Origin with correct token", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/v1/workspaces/x/docs",
        headers: { Host: "127.0.0.1", Authorization: `Bearer ${fixture.token}` },
      });
      expect(res.body).toBe("inner-reached");
    });

    it("allows a loopback Origin on a different port (Vite dev server)", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/v1/workspaces/x/docs",
        headers: {
          Host: "127.0.0.1",
          Origin: "http://localhost:5173",
          Authorization: `Bearer ${fixture.token}`,
        },
      });
      expect(res.body).toBe("inner-reached");
    });

    it("refuses a non-http (https) loopback Origin (403)", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/v1/workspaces/x/docs",
        headers: {
          Host: "127.0.0.1",
          Origin: "https://127.0.0.1:5173",
          Authorization: `Bearer ${fixture.token}`,
        },
      });
      expect(res.statusCode).toBe(403);
    });

    it("accepts an IPv6 loopback Origin", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/v1/workspaces/x/docs",
        headers: {
          Host: "127.0.0.1",
          Origin: "http://[::1]:5173",
          Authorization: `Bearer ${fixture.token}`,
        },
      });
      expect(res.body).toBe("inner-reached");
    });

    it("accepts an IPv6 loopback Host header", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/v1/workspaces/x/docs",
        headers: {
          Host: "[::1]",
          Authorization: `Bearer ${fixture.token}`,
        },
      });
      expect(res.body).toBe("inner-reached");
    });
  });

  describe("Origin allowlist", () => {
    it("allows an explicitly allow-listed Origin", async () => {
      const f = await startFixtureWithOrigins(["http://example.com"]);
      try {
        const res = await httpRequest({
          port: f.port,
          method: "GET",
          path: "/v1/workspaces/x/docs",
          headers: {
            Host: "127.0.0.1",
            Origin: "http://example.com",
            Authorization: `Bearer ${f.token}`,
          },
        });
        expect(res.body).toBe("inner-reached");
      } finally {
        await f.close();
      }
    });
  });

  describe("WebSocket upgrade gate", () => {
    function makeWsKey(): string {
      return crypto.randomBytes(16).toString("base64");
    }

    // Separate fixture for WS tests so we can manage lifecycle independently
    async function wsFixture(): Promise<HostFixture> {
      const result = await startDaemonHost({ inner: stubInner() });
      return { ...result, base: `http://127.0.0.1:${result.port}` };
    }

    function sendUpgrade(
      port: number,
      headers: Record<string, string>,
      opts?: { path?: string }
    ): Promise<{ firstLine: string; fullResponse: string; socket: net.Socket }> {
      return new Promise((resolve, reject) => {
        const sock = net.createConnection({ port, host: "127.0.0.1" });
        let data = "";
        let resolved = false;

        const mergedHeaders: Record<string, string> = {
          Host: "127.0.0.1",
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          ...headers,
        };

        const headerLines = Object.entries(mergedHeaders)
          .map(([k, v]) => `${k}: ${v}`)
          .join("\r\n");

        const requestPath = opts?.path ?? "/v1/events";
        const req = `GET ${requestPath} HTTP/1.1\r\n${headerLines}\r\n\r\n`;

        function doResolve(): void {
          if (!resolved) {
            resolved = true;
            const [firstLine] = data.split("\r\n");
            resolve({ firstLine: firstLine ?? "", fullResponse: data, socket: sock });
          }
        }

        // Safety timeout: resolve after 3s regardless
        const safetyTimer = setTimeout(doResolve, 3000);

        sock.on("connect", () => sock.write(req));
        sock.on("data", (chunk) => {
          data += chunk.toString();
          if (data.includes("\r\n\r\n")) {
            clearTimeout(safetyTimer);
            doResolve();
          }
        });
        sock.on("close", () => {
          clearTimeout(safetyTimer);
          doResolve();
        });
        sock.on("error", (err) => {
          clearTimeout(safetyTimer);
          if (!resolved) {
            if ((err as NodeJS.ErrnoException).code === "ECONNRESET") {
              doResolve();
            } else {
              resolved = true;
              reject(err);
            }
          }
        });
      });
    }

    it("refuses the WS upgrade with no token (401)", async () => {
      const f = await wsFixture();
      try {
        const wsKey = makeWsKey();
        const result = await sendUpgrade(f.port, { "Sec-WebSocket-Key": wsKey });
        result.socket.destroy();
        expect(result.firstLine).toMatch(/^HTTP\/1\.1 401\b/);
        expect(result.fullResponse).not.toContain("Sec-WebSocket-Accept");
      } finally {
        await f.close();
      }
    });

    it("refuses the WS upgrade with a foreign Origin (403)", async () => {
      const f = await wsFixture();
      try {
        const wsKey = makeWsKey();
        const result = await sendUpgrade(f.port, {
          "Sec-WebSocket-Key": wsKey,
          Origin: "http://evil.com",
          Authorization: `Bearer ${f.token}`,
        });
        result.socket.destroy();
        expect(result.firstLine).toMatch(/^HTTP\/1\.1 403\b/);
        expect(result.fullResponse).not.toContain("Sec-WebSocket-Accept");
      } finally {
        await f.close();
      }
    });

    it("accepts the WS upgrade with correct token and loopback Host (101)", async () => {
      const f = await wsFixture();
      let upgradeSocket: net.Socket | undefined;
      try {
        const wsKey = makeWsKey();
        const result = await sendUpgrade(f.port, {
          "Sec-WebSocket-Key": wsKey,
          Authorization: `Bearer ${f.token}`,
        });
        upgradeSocket = result.socket;
        expect(result.firstLine).toMatch(/^HTTP\/1\.1 101/);
        expect(result.fullResponse).toContain("Upgrade: websocket");
        expect(result.fullResponse).toContain("Sec-WebSocket-Accept:");
        const expectedAccept = crypto
          .createHash("sha1")
          .update(wsKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
          .digest("base64");
        expect(result.fullResponse).toContain(`Sec-WebSocket-Accept: ${expectedAccept}`);
      } finally {
        // Destroy the client socket (server destroys its side in close())
        upgradeSocket?.destroy();
        await f.close();
      }
    });

    it("refuses the WS upgrade with a non-loopback Host (403)", async () => {
      const f = await wsFixture();
      try {
        const wsKey = makeWsKey();
        const result = await sendUpgrade(f.port, {
          "Sec-WebSocket-Key": wsKey,
          Authorization: `Bearer ${f.token}`,
          Host: "evil.com",
        });
        result.socket.destroy();
        expect(result.firstLine).toMatch(/^HTTP\/1\.1 403\b/);
      } finally {
        await f.close();
      }
    });

    it("refuses the WS upgrade on a wrong path (404)", async () => {
      const f = await wsFixture();
      try {
        const wsKey = makeWsKey();
        const result = await sendUpgrade(
          f.port,
          { "Sec-WebSocket-Key": wsKey, Authorization: `Bearer ${f.token}` },
          { path: "/v1/not-events" }
        );
        result.socket.destroy();
        expect(result.firstLine).toMatch(/^HTTP\/1\.1 404\b/);
      } finally {
        await f.close();
      }
    });

    it("refuses the WS upgrade with a missing Sec-WebSocket-Key (400)", async () => {
      const f = await wsFixture();
      try {
        const result = await sendUpgrade(f.port, {
          Authorization: `Bearer ${f.token}`,
        });
        result.socket.destroy();
        expect(result.firstLine).toMatch(/^HTTP\/1\.1 400\b/);
      } finally {
        await f.close();
      }
    });
  });

  describe("SEC-002 regression: auth semantics preserved + UI-surface fetch-metadata gate", () => {
    // Fixture with a bundleDir so the UI surface is active.
    let sec002Port: number;
    let sec002Token: string;
    let sec002BundleDir: string;
    let sec002Close: () => Promise<void>;

    beforeEach(async () => {
      sec002BundleDir = await makeTempDir();

      // Minimal bundle: index.html so the SPA fallback has something to serve.
      await fs.promises.writeFile(
        path.join(sec002BundleDir, "index.html"),
        "<!doctype html><html><body>app</body></html>",
        "utf8"
      );

      const result = await startDaemonHost({
        inner: stubInner(),
        bundleDir: sec002BundleDir,
      });
      sec002Port = result.port;
      sec002Token = result.token;
      sec002Close = result.close;
    });

    afterEach(async () => {
      await sec002Close();
      fs.rmSync(sec002BundleDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    // (a) API auth: no token → 401 regardless of Origin presence/absence
    it("(a) /v1 request without bearer token is 401 with no Origin header", async () => {
      const res = await httpRequest({
        port: sec002Port,
        method: "GET",
        path: "/v1/workspaces/x/docs",
        headers: { Host: "127.0.0.1" },
      });
      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.body) as Record<string, unknown>;
      expect(body["code"]).toBe("unauthorized");
    });

    it("(a) /v1 request without bearer token is 401 even with a loopback Origin", async () => {
      const res = await httpRequest({
        port: sec002Port,
        method: "GET",
        path: "/v1/workspaces/x/docs",
        headers: { Host: "127.0.0.1", Origin: "http://localhost:5173" },
      });
      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.body) as Record<string, unknown>;
      expect(body["code"]).toBe("unauthorized");
    });

    // (b) API auth: valid token + loopback Origin → inner reached
    it("(b) /v1 request with valid token and loopback Origin reaches inner", async () => {
      const res = await httpRequest({
        port: sec002Port,
        method: "GET",
        path: "/v1/workspaces/x/docs",
        headers: {
          Host: "127.0.0.1",
          Origin: "http://localhost:5173",
          Authorization: `Bearer ${sec002Token}`,
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe("inner-reached");
    });

    it("(b) /v1 request with valid token and no Origin reaches inner", async () => {
      const res = await httpRequest({
        port: sec002Port,
        method: "GET",
        path: "/v1/workspaces/x/docs",
        headers: {
          Host: "127.0.0.1",
          Authorization: `Bearer ${sec002Token}`,
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe("inner-reached");
    });

    // (c) UI surface: tokenless request with NO Origin and NO Sec-Fetch headers is refused
    it("(c) UI GET / with no Origin and no Sec-Fetch headers is refused (403)", async () => {
      const res = await httpRequest({
        port: sec002Port,
        method: "GET",
        path: "/",
        headers: { Host: "127.0.0.1" },
      });
      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body) as Record<string, unknown>;
      expect(body["code"]).toBe("forbidden");
      // Must not leak HTML content
      expect(res.body).not.toContain("<!doctype html>");
    });

    it("(c) UI GET /workspaces/abc with no Origin and no Sec-Fetch headers is refused (403)", async () => {
      const res = await httpRequest({
        port: sec002Port,
        method: "GET",
        path: "/workspaces/abc",
        headers: { Host: "127.0.0.1" },
      });
      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body) as Record<string, unknown>;
      expect(body["code"]).toBe("forbidden");
    });

    // (d) UI navigation: Sec-Fetch-Site: same-origin + Sec-Fetch-Dest: document → served
    it("(d) UI GET / with Sec-Fetch-Site: same-origin + Sec-Fetch-Dest: document is served", async () => {
      const res = await httpRequest({
        port: sec002Port,
        method: "GET",
        path: "/",
        headers: {
          Host: "127.0.0.1",
          "Sec-Fetch-Site": "same-origin",
          "Sec-Fetch-Dest": "document",
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("<!doctype html>");
    });

    it("(d) UI GET /workspaces/abc with Sec-Fetch-Site: same-origin + Sec-Fetch-Dest: document is served", async () => {
      const res = await httpRequest({
        port: sec002Port,
        method: "GET",
        path: "/workspaces/abc",
        headers: {
          Host: "127.0.0.1",
          "Sec-Fetch-Site": "same-origin",
          "Sec-Fetch-Dest": "document",
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("<!doctype html>");
    });

    it("(d) UI same-origin JS fetch (Sec-Fetch-Site: same-origin, no Dest) is served", async () => {
      // JS-initiated fetches send Sec-Fetch-Site: same-origin but may omit Sec-Fetch-Dest
      // or send 'empty'. The same-origin site header alone is sufficient.
      const res = await httpRequest({
        port: sec002Port,
        method: "GET",
        path: "/",
        headers: {
          Host: "127.0.0.1",
          "Sec-Fetch-Site": "same-origin",
        },
      });
      expect(res.statusCode).toBe(200);
    });

    it("(d) top-level navigation with Sec-Fetch-Site: none + Sec-Fetch-Dest: document is served", async () => {
      // First-time navigation (no referrer): Sec-Fetch-Site = none
      const res = await httpRequest({
        port: sec002Port,
        method: "GET",
        path: "/",
        headers: {
          Host: "127.0.0.1",
          "Sec-Fetch-Site": "none",
          "Sec-Fetch-Dest": "document",
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("<!doctype html>");
    });
  });
});
