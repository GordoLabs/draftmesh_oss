/**
 * Issue #1080: `GET /v1/health` is public liveness, and the exact deployed git
 * commit is not public — it times a patch window and fingerprints the build.
 * The ops worker's deploy watcher still needs it (#897, spec D5), so the
 * commit rides only on an answer to a caller presenting the host's configured
 * `buildCommitToken` (the ops console bearer on the cloud host).
 *
 * A source run bakes no commit, so this file stamps one through the same
 * build-time global the bundler defines, BEFORE the host module loads.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const OPS_TOKEN = "ops-console-secret-for-test";

let createDaemonHostListener: typeof import("../src/host/host.js").createDaemonHostListener;

beforeAll(async () => {
  vi.stubGlobal("__DRAFTMESH_BUILD_COMMIT__", COMMIT);
  vi.resetModules();
  ({ createDaemonHostListener } = await import("../src/host/host.js"));
});

afterAll(() => {
  vi.unstubAllGlobals();
});

async function withHost(
  buildCommitToken: string | undefined,
  run: (port: number) => Promise<void>
): Promise<void> {
  const listener = createDaemonHostListener({
    inner: (_req, res) => {
      res.writeHead(500);
      res.end();
    },
    token: "owner-token",
    ...(buildCommitToken !== undefined ? { buildCommitToken } : {}),
  });
  const server = http.createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run((server.address() as AddressInfo).port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function health(port: number, bearer?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/health`, {
    headers: bearer !== undefined ? { authorization: `Bearer ${bearer}` } : {},
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("GET /v1/health and the build commit (issue #1080)", () => {
  it("answers an unauthenticated caller with liveness only — no commit string", async () => {
    await withHost(OPS_TOKEN, async (port) => {
      const res = await health(port);
      expect(res.status).toBe(200);
      expect(Object.keys(res.body).sort()).toEqual(["apiVersion", "ok"]);
      expect(JSON.stringify(res.body)).not.toContain(COMMIT);
    });
  });

  it("answers a wrong bearer with liveness only, never a 401", async () => {
    await withHost(OPS_TOKEN, async (port) => {
      for (const bearer of ["nope", "owner-token", `${OPS_TOKEN}x`]) {
        const res = await health(port, bearer);
        expect(res.status, bearer).toBe(200);
        expect(res.body["buildCommit"], bearer).toBeUndefined();
      }
    });
  });

  it("names the commit to a caller presenting the ops bearer", async () => {
    await withHost(OPS_TOKEN, async (port) => {
      const res = await health(port, OPS_TOKEN);
      expect(res.status).toBe(200);
      expect(res.body["buildCommit"]).toBe(COMMIT);
    });
  });

  it("never names the commit on a host with no token configured (the local daemon)", async () => {
    await withHost(undefined, async (port) => {
      const res = await health(port, OPS_TOKEN);
      expect(res.body["buildCommit"]).toBeUndefined();
    });
  });
});
