import * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { startDaemonHost } from "../../apps/daemon/src/host/host.js";
import { STATIC_CSP, contentTypeFor } from "../../apps/daemon/src/host/static.js";

function stubInner(): http.RequestListener {
  return (_req, res) => {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: "not_found", action: "retry", message: "Not found", retryable: false }));
  };
}

async function makeTempDir(): Promise<string> {
  return fs.promises.mkdtemp(path.join(os.tmpdir(), "host-static-test-"));
}

function httpRequest(opts: {
  port: number;
  method: string;
  path: string;
  headers: Record<string, string>;
}): Promise<{ statusCode: number; body: string; headers: http.IncomingHttpHeaders }> {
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
        res.on("end", () =>
          resolve({ statusCode: res.statusCode ?? 0, body, headers: res.headers })
        );
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    req.end();
  });
}

interface StaticFixture {
  port: number;
  token: string;
  bundleDir: string;
  close: () => Promise<void>;
}

async function startStaticFixture(): Promise<StaticFixture> {
  const bundleDir = await makeTempDir();

  await fs.promises.writeFile(
    path.join(bundleDir, "index.html"),
    "<!doctype html><html><head><title>DraftMesh</title></head><body>app</body></html>",
    "utf8"
  );
  await fs.promises.mkdir(path.join(bundleDir, "assets"), { recursive: true });
  await fs.promises.writeFile(
    path.join(bundleDir, "assets", "app-3f9a1c.js"),
    "console.log('app');",
    "utf8"
  );
  await fs.promises.writeFile(
    path.join(bundleDir, "assets", "style-aa11.css"),
    "body { margin: 0; }",
    "utf8"
  );
  await fs.promises.mkdir(path.join(bundleDir, "data"), { recursive: true });
  await fs.promises.writeFile(
    path.join(bundleDir, "data", "config.json"),
    JSON.stringify({ ok: true }),
    "utf8"
  );
  await fs.promises.mkdir(path.join(bundleDir, "help"), { recursive: true });
  await fs.promises.writeFile(path.join(bundleDir, "help", "editor.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await fs.promises.writeFile(
    path.join(bundleDir, "manifest.webmanifest"),
    JSON.stringify({ name: "DraftMesh", short_name: "DraftMesh", start_url: "/", display: "standalone" }),
    "utf8"
  );

  const result = await startDaemonHost({
    inner: stubInner(),
    bundleDir,
    info: { version: "1.2.3", engine: { name: "draftmesh-engine" }, deviceId: "dev-abc" },
  });

  return {
    port: result.port,
    token: result.token,
    bundleDir,
    close: result.close,
  };
}

describe("HOST-003: Static bundle serving", () => {
  let fixture: StaticFixture;

  beforeEach(async () => {
    fixture = await startStaticFixture();
  });

  afterEach(async () => {
    await fixture.close();
    fs.rmSync(fixture.bundleDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  describe("Happy bundle path", () => {
    it("keeps a non-HTML fetch-metadata refusal as JSON", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/",
        headers: { Host: "127.0.0.1", Accept: "application/json" },
      });
      expect(res.statusCode).toBe(403);
      expect(res.headers["content-type"]).toBe("application/json");
      expect(JSON.parse(res.body)).toMatchObject({
        code: "forbidden",
        message: "Open this address in a web browser to use DraftMesh.",
      });
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
      expect(res.body).not.toContain(fixture.token);
    });

    it("tells a raw HTML root request to open the address in a browser, with no download link (#1533)", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/",
        headers: { Host: "127.0.0.1", Accept: "text/html" },
      });
      expect(res.statusCode).toBe(403);
      expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body).toContain("Open this address in a web browser to use DraftMesh.");
      expect(res.body).not.toContain("draftmesh" + ".com/download");
      expect(res.body).not.toContain("npx -y draftmesh open");
      expect(res.body).not.toContain(fixture.token);
    });

    it("returns a generic HTML page for an HTML fetch-metadata refusal", async () => {
      const guestToken = "guest-secret-document-token";
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: `/guest/${guestToken}`,
        headers: { Host: "127.0.0.1", Accept: "text/html,application/xhtml+xml" },
      });
      expect(res.statusCode).toBe(403);
      expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(res.body).toContain("<title>DraftMesh</title>");
      expect(res.body).toContain('<meta property="og:title" content="DraftMesh">');
      expect(res.body).toContain(
        '<meta property="og:description" content="Open this link in your browser">'
      );
      expect(res.body).toContain("<p>Open this link in your browser</p>");
      expect(res.body).not.toContain(guestToken);
      expect(res.body).not.toContain(fixture.token);

      const head = await httpRequest({
        port: fixture.port,
        method: "HEAD",
        path: `/guest/${guestToken}`,
        headers: { Host: "127.0.0.1", Accept: "TEXT/HTML" },
      });
      expect(head.statusCode).toBe(403);
      expect(head.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(head.body).toBe("");
    });
    it("GET / returns index.html with text/html content-type and no-cache", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "document" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toMatch(/text\/html/);
      expect(res.headers["cache-control"]).toBe("no-cache");
      expect(res.body).toContain("<!doctype html>");
    });

    it("GET /assets/app-3f9a1c.js returns JS bytes with application/javascript and immutable cache", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/assets/app-3f9a1c.js",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("application/javascript");
      expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
      expect(res.body).toContain("console.log");
    });

    it("GET /assets/style-aa11.css returns CSS bytes with text/css and immutable cache", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/assets/style-aa11.css",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("text/css");
      expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
      expect(res.body).toContain("margin");
    });

    it("serves a .json asset with application/json content-type", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/data/config.json",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("application/json");
      expect(res.body).toContain('"ok"');
    });

    it("serves manifest.webmanifest with application/manifest+json (#191 PWA install)", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/manifest.webmanifest",
        // What Chromium's manifest fetch looks like: same-origin, no Origin header.
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "manifest" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("application/manifest+json");
      expect(JSON.parse(res.body)).toMatchObject({ name: "DraftMesh", display: "standalone" });
    });

    it("lets unhashed top-level files revalidate, and keeps hashed assets immutable", async () => {
      // The manifest and its icons carry stable names and ARE the installed
      // PWA's identity: frozen for a year, a corrected one never arrives.
      const manifest = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/manifest.webmanifest",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" },
      });
      expect(manifest.headers["cache-control"]).toBe("no-cache");

      const hashed = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/assets/app-3f9a1c.js",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" },
      });
      expect(hashed.statusCode).toBe(200);
      expect(hashed.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    });

    it("revalidates unhashed files in a subdirectory, like the Help screenshots (#520)", async () => {
      // `shots:help` writes help/*.png under stable names; only Vite's assets/
      // is content-hashed. Immutable, a redesigned screenshot never arrived.
      const shot = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/help/editor.png",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" },
      });
      expect(shot.statusCode).toBe(200);
      expect(shot.headers["content-type"]).toBe("image/png");
      expect(shot.headers["cache-control"]).toBe("no-cache");
      expect(shot.headers["etag"]).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/);
      const data = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/data/config.json",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" },
      });
      expect(data.headers["cache-control"]).toBe("no-cache");
    });

    it("answers a matching If-None-Match with a bodiless 304 so revalidation is cheap (#520)", async () => {
      const first = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/help/editor.png",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" },
      });
      const etag = first.headers["etag"];
      expect(typeof etag).toBe("string");
      const again = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/help/editor.png",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin", "If-None-Match": `"other", ${String(etag)}` },
      });
      expect(again.statusCode).toBe(304);
      expect(again.body).toBe("");
      expect(again.headers["etag"]).toBe(etag);
      expect(again.headers["cache-control"]).toBe("no-cache");

      const stale = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/help/editor.png",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin", "If-None-Match": 'W/"0-0"' },
      });
      expect(stale.statusCode).toBe(200);

      // Hashed assets carry no validator: they never need to revalidate.
      const hashed = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/assets/app-3f9a1c.js",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin", "If-None-Match": "*" },
      });
      expect(hashed.statusCode).toBe(200);
      expect(hashed.headers["etag"]).toBeUndefined();
    });
  });

  describe("contentTypeFor", () => {
    it("maps .webmanifest to application/manifest+json", () => {
      expect(contentTypeFor("/bundle/manifest.webmanifest")).toBe("application/manifest+json");
      expect(contentTypeFor("/bundle/MANIFEST.WEBMANIFEST")).toBe("application/manifest+json");
    });

    it("maps the PWA icon extensions", () => {
      expect(contentTypeFor("/bundle/icon.svg")).toBe("image/svg+xml");
      expect(contentTypeFor("/bundle/icon-192.png")).toBe("image/png");
      expect(contentTypeFor("/bundle/favicon.ico")).toBe("image/x-icon");
    });

    it("falls back to application/octet-stream for an unknown extension", () => {
      expect(contentTypeFor("/bundle/thing.bin")).toBe("application/octet-stream");
    });
  });

  describe("SPA fallback vs API boundary", () => {
    it("GET /workspaces/abc/docs/plan.md (has an extension, not a file) returns 404, not SPA fallback", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/workspaces/abc/docs/plan.md",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" },
      });
      // plan.md has an extension so it should 404 as missing asset, not SPA fallback
      expect(res.statusCode).toBe(404);
    });

    it("GET /workspaces/abc (no extension, not a file) returns index.html via SPA fallback", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/workspaces/abc",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "document" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toMatch(/text\/html/);
      expect(res.body).toContain("<!doctype html>");
    });

    it("GET /v1/does-not-exist with valid token is handled by API (not SPA fallback)", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/v1/does-not-exist",
        headers: { Host: "127.0.0.1", Authorization: `Bearer ${fixture.token}` },
      });
      // Should be delegated to inner (our stubInner returns a JSON 404)
      expect(res.statusCode).toBe(404);
      expect(res.headers["content-type"]).toMatch(/application\/json/);
      const body = JSON.parse(res.body) as Record<string, unknown>;
      expect(body["code"]).toBe("not_found");
    });

    it("GET /v1/does-not-exist without token returns 401 JSON (not SPA HTML)", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/v1/does-not-exist",
        headers: { Host: "127.0.0.1" },
      });
      expect(res.statusCode).toBe(401);
      expect(res.headers["content-type"]).toMatch(/application\/json/);
      const body = JSON.parse(res.body) as Record<string, unknown>;
      expect(body["code"]).toBe("unauthorized");
    });
  });

  describe("Path traversal defense", () => {
    // Note: Sec-Fetch-Site: same-origin is included so the SEC-002 fetch-metadata gate
    // passes and the traversal-specific guard can be exercised independently.
    it("refuses GET /../../etc/passwd (400/404, not file contents)", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/../../etc/passwd",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" },
      });
      // Raw `..` segments are caught before URL normalization; expect 400
      expect(res.statusCode).toBe(400);
      expect(res.body).not.toContain("root:");
    });

    it("refuses GET /..%2f..%2fetc%2fpasswd (percent-encoded traversal)", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/..%2f..%2fetc%2fpasswd",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" },
      });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);
      expect(res.body).not.toContain("root:");
    });

    it("refuses GET with null byte (%00) in path", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/index%00.html",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" },
      });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);
    });

    it("refuses GET with a backslash-encoded traversal (%5c)", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/..%5c..%5cetc%5cpasswd",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" },
      });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);
      expect(res.body).not.toContain("root:");
    });

    it("refuses an absolute-path request (//etc/passwd) without leaking file contents", async () => {
      // Node's WHATWG URL parses //etc/passwd as host=etc, pathname=/passwd.
      // relPath becomes "passwd" (no extension). Without Sec-Fetch headers the
      // SEC-002 gate fires first (403); with them it resolves to SPA fallback (200).
      // In no case does the server return the contents of /etc/passwd.
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "//etc/passwd",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "document" },
      });
      expect(res.body).not.toContain("root:");
      // The path resolves to SPA fallback (200), not the actual /etc/passwd file.
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("<!doctype html>");
    });

    it("cannot reach a file just outside the bundle root via any encoding", async () => {
      // Place a canary file just outside the bundle root
      const parentDir = path.dirname(fixture.bundleDir);
      const canaryName = `canary-${Date.now()}.txt`;
      const canaryPath = path.join(parentDir, canaryName);
      await fs.promises.writeFile(canaryPath, "SECRET_CANARY", "utf8");

      try {
        const encodedPath = `/../${canaryName}`;
        const res = await httpRequest({
          port: fixture.port,
          method: "GET",
          path: encodedPath,
          headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" },
        });
        expect(res.statusCode).toBeGreaterThanOrEqual(400);
        expect(res.statusCode).toBeLessThan(500);
        expect(res.body).not.toContain("SECRET_CANARY");

        const encodedPath2 = `/%2e%2e%2f${canaryName}`;
        const res2 = await httpRequest({
          port: fixture.port,
          method: "GET",
          path: encodedPath2,
          headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" },
        });
        expect(res2.statusCode).toBeGreaterThanOrEqual(400);
        expect(res2.statusCode).toBeLessThan(500);
        expect(res2.body).not.toContain("SECRET_CANARY");
      } finally {
        await fs.promises.unlink(canaryPath).catch(() => undefined);
      }
    });
  });

  describe("GET /v1/info", () => {
    it("returns 200 with version, engine, apiVersion, deviceId when token is valid", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/v1/info",
        headers: { Host: "127.0.0.1", Authorization: `Bearer ${fixture.token}` },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body) as Record<string, unknown>;
      expect(body["version"]).toBe("1.2.3");
      expect(body["engine"]).toEqual({ name: "draftmesh-engine" });
      expect(body["apiVersion"]).toBe("1");
      expect(body["deviceId"]).toBe("dev-abc");
      expect(body["documentSaveGzip"]).toBe(true);
      // A source run has no verified build revision to claim. Packaged builds
      // add this optional field from their embedded commit.
      expect(body).not.toHaveProperty("buildCommit");
    });

    it("returns 401 unauthorized when called without a token", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/v1/info",
        headers: { Host: "127.0.0.1" },
      });
      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.body) as Record<string, unknown>;
      expect(body["code"]).toBe("unauthorized");
    });

    it("returns 403 forbidden when called from a foreign Origin", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/v1/info",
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
  });

  describe("No bundle / dev mode graceful degrade", () => {
    let noBundlePort: number;
    let noBundleToken: string;
    let noBundleClose: () => Promise<void>;

    beforeEach(async () => {
      const result = await startDaemonHost({
        inner: stubInner(),
        bundleDir: "/nonexistent/path/that/does/not/exist",
      });
      noBundlePort = result.port;
      noBundleToken = result.token;
      noBundleClose = result.close;
    });

    afterEach(async () => {
      await noBundleClose();
    });

    it("GET / returns 404 (not a crash) when bundle dir is absent", async () => {
      const res = await httpRequest({
        port: noBundlePort,
        method: "GET",
        path: "/",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "document" },
      });
      expect(res.statusCode).toBe(404);
    });

    it("GET /v1/health still returns 200 when bundle dir is absent", async () => {
      const res = await httpRequest({
        port: noBundlePort,
        method: "GET",
        path: "/v1/health",
        headers: { Host: "127.0.0.1" },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body) as Record<string, unknown>;
      expect(body["ok"]).toBe(true);
    });

    it("GET /assets/missing.js returns 404 (not 500) when bundle dir is absent", async () => {
      const res = await httpRequest({
        port: noBundlePort,
        method: "GET",
        path: "/assets/missing.js",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" },
      });
      expect(res.statusCode).toBe(404);
    });

    it("API routes still respond when bundle dir is absent (valid token reaches inner)", async () => {
      const res = await httpRequest({
        port: noBundlePort,
        method: "GET",
        path: "/v1/workspaces",
        headers: { Host: "127.0.0.1", Authorization: `Bearer ${noBundleToken}` },
      });
      // inner is our stub returning 404 JSON — inner should be reachable
      expect(res.statusCode).toBe(404);
      expect(res.headers["content-type"]).toMatch(/application\/json/);
    });
  });

  describe("Method restriction on UI surface", () => {
    it("POST / returns 405", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "POST",
        path: "/",
        headers: { Host: "127.0.0.1" },
      });
      expect(res.statusCode).toBe(405);
    });

    it("DELETE /assets/app-3f9a1c.js returns 405", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "DELETE",
        path: "/assets/app-3f9a1c.js",
        headers: { Host: "127.0.0.1" },
      });
      expect(res.statusCode).toBe(405);
    });
  });

  describe("Undefined bundleDir", () => {
    let undefinedBundlePort: number;
    let undefinedBundleClose: () => Promise<void>;

    beforeEach(async () => {
      const result = await startDaemonHost({
        inner: stubInner(),
      });
      undefinedBundlePort = result.port;
      undefinedBundleClose = result.close;
    });

    afterEach(async () => {
      await undefinedBundleClose();
    });

    it("GET / returns 404 when bundleDir is undefined", async () => {
      const res = await httpRequest({
        port: undefinedBundlePort,
        method: "GET",
        path: "/",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "document" },
      });
      expect(res.statusCode).toBe(404);
    });

    it("GET /v1/health still works when bundleDir is undefined", async () => {
      const res = await httpRequest({
        port: undefinedBundlePort,
        method: "GET",
        path: "/v1/health",
        headers: { Host: "127.0.0.1" },
      });
      expect(res.statusCode).toBe(200);
    });
  });

  describe("SEC001: Security headers", () => {
    it("GET / (SPA index.html) carries Content-Security-Policy, X-Frame-Options, X-Content-Type-Options, Content-Type, and Cache-Control", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "document" },
      });
      expect(res.statusCode).toBe(200);
      // Existing header assertions preserved
      expect(res.headers["content-type"]).toMatch(/text\/html/);
      expect(res.headers["cache-control"]).toBe("no-cache");
      // SEC001 security headers
      expect(res.headers["content-security-policy"]).toBe(STATIC_CSP);
      expect(res.headers["x-frame-options"]).toBe("DENY");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
    });

    it("GET /workspaces/abc (SPA fallback) also carries the three security headers", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/workspaces/abc",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "document" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-security-policy"]).toBe(STATIC_CSP);
      expect(res.headers["x-frame-options"]).toBe("DENY");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
    });

    it("GET /assets/app-3f9a1c.js (hashed asset) carries X-Content-Type-Options but NOT Content-Security-Policy or X-Frame-Options", async () => {
      const res = await httpRequest({
        port: fixture.port,
        method: "GET",
        path: "/assets/app-3f9a1c.js",
        headers: { Host: "127.0.0.1", "Sec-Fetch-Site": "same-origin" },
      });
      expect(res.statusCode).toBe(200);
      // nosniff on all responses
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      // CSP and framing guards are HTML-document-only
      expect(res.headers["content-security-policy"]).toBeUndefined();
      expect(res.headers["x-frame-options"]).toBeUndefined();
    });

    it("STATIC_CSP permits 'self' for script-src so SPA first-party scripts are not blocked", () => {
      expect(STATIC_CSP).toContain("script-src 'self'");
    });

    it("STATIC_CSP permits blob: for img-src so fetched workspace image assets render (#73)", () => {
      // An <img> can never carry the daemon bearer token, so an asset is
      // fetched through the authed request closure and shown as an object URL.
      expect(STATIC_CSP).toContain("img-src 'self' data: blob:");
    });

    it("STATIC_CSP permits 'self' for connect-src so same-origin /v1 fetch calls are not blocked", () => {
      expect(STATIC_CSP).toContain("connect-src 'self'");
    });
  });
});
