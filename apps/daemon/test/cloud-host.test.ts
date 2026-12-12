// DEPLOY-004/005 — cloud-host composition: injected token, public Host gate,
// same-origin discovery endpoint, and no discovery file. Boots through
// composeHost (#1407 Wave C); the local daemon it was once a regression
// against is deleted (#1407 Wave D).
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import * as fsPromises from "node:fs/promises";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { composeHost, type HostHandle } from "../src/host/compose-host.js";
import { composeHostStubOptions } from "./compose-host-fixture.js";

const PUBLIC_HOST = "app.example.com";
const TOKEN = "cloud-token-0123456789abcdef0123456789abcdef";

let handle: HostHandle;
let stateDir: string;

// fetch (undici) refuses to override the Host header, so drive requests with
// node:http where arbitrary headers are allowed.
function request(opts: {
  path: string;
  host?: string;
  bearer?: string;
  /** Override the default same-origin fetch-metadata headers. */
  secFetch?: { site?: string; dest?: string };
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: handle.port,
        path: opts.path,
        headers: {
          ...(opts.host !== undefined ? { host: opts.host } : {}),
          ...(opts.bearer !== undefined ? { authorization: `Bearer ${opts.bearer}` } : {}),
          // Satisfy the UI surface's fetch-metadata gate for absent-Origin GETs.
          "sec-fetch-site": opts.secFetch?.site ?? "same-origin",
          ...(opts.secFetch?.dest !== undefined ? { "sec-fetch-dest": opts.secFetch.dest } : {}),
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      }
    );
    req.on("error", reject);
    req.end();
  });
}

beforeAll(async () => {
  stateDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "dm-cloud-state-"));
  const bundleDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "dm-cloud-bundle-"));
  await fsPromises.writeFile(path.join(bundleDir, "index.html"), "<!doctype html>CLOUD", "utf8");

  handle = await composeHost(
    await composeHostStubOptions({
      bundleDir,
      stateDir,
      token: TOKEN,
      allowedHosts: [PUBLIC_HOST],
      allowedOrigins: [`https://${PUBLIC_HOST}`],
      port: 0,
    })
  );
});

afterAll(async () => {
  await handle.close();
});

describe("cloud host composition", () => {
  it("uses the injected token verbatim", () => {
    expect(handle.token).toBe(TOKEN);
  });

  it("accepts the public hostname at the Host gate (UI surface)", async () => {
    const res = await request({ path: "/", host: PUBLIC_HOST });
    expect(res.status).toBe(200);
    expect(res.body).toContain("CLOUD");
  });

  it("still accepts loopback Hosts", async () => {
    const res = await request({ path: "/v1/health", host: `127.0.0.1:${handle.port}` });
    expect(res.status).toBe(200);
  });

  it("rejects a foreign Host", async () => {
    const res = await request({ path: "/", host: "evil.example.com" });
    expect(res.status).toBe(403);
  });

  it("serves same-origin discovery with the token and sameOrigin flag", async () => {
    const res = await request({ path: "/__draftmesh/discovery", host: PUBLIC_HOST });
    expect(res.status).toBe(200);
    const payload = JSON.parse(res.body) as Record<string, unknown>;
    expect(payload["token"]).toBe(TOKEN);
    expect(payload["sameOrigin"]).toBe(true);
    expect(typeof payload["port"]).toBe("number");
  });

  // Regression (dogfood 2026-07-23): signing in redirected auth.workos.com →
  // /auth/callback → /, and the landing navigation is scored cross-site across the
  // redirect chain with no Origin header. The UI surface refused it and rendered the
  // raw `forbidden` envelope as the whole page; a plain reload (site: none) worked,
  // which is exactly what made it look intermittent.
  it("serves the SPA to a cross-site top-level navigation (post-sign-in landing)", async () => {
    const res = await request({
      path: "/",
      host: PUBLIC_HOST,
      secFetch: { site: "cross-site", dest: "document" },
    });
    expect(res.status).toBe(200);
    expect(res.body).toContain("CLOUD");
  });

  it("still refuses a cross-site subresource read of the UI surface", async () => {
    const res = await request({
      path: "/",
      host: PUBLIC_HOST,
      secFetch: { site: "cross-site", dest: "empty" },
    });
    expect(res.status).toBe(403);
  });

  it("still refuses a cross-site framed load of the UI surface", async () => {
    const res = await request({
      path: "/",
      host: PUBLIC_HOST,
      secFetch: { site: "cross-site", dest: "iframe" },
    });
    expect(res.status).toBe(403);
  });

  it("gates /v1 on the injected bearer token under the public hostname", async () => {
    const denied = await request({ path: "/v1/info", host: PUBLIC_HOST });
    expect(denied.status).toBe(401);
    const granted = await request({ path: "/v1/info", host: PUBLIC_HOST, bearer: TOKEN });
    expect(granted.status).toBe(200);
  });
});
