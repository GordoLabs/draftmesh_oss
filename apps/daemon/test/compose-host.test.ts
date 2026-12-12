// ---------------------------------------------------------------------------
// composeHost (#1407, hosted-only Phase 1 Wave C): the ONE hosted composition.
//
// Booted over stub service seams (compose-host-fixture.ts), no Postgres and no
// Docker. Each case pins one thing the cloud host used to get from the local
// daemon's `overrides` and must still get, or one local-only behaviour it must
// no longer have.
// ---------------------------------------------------------------------------

import * as fsPromises from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeHost, type ComposeHostOptions, type HostHandle } from "../src/host/compose-host.js";
import { composeHostStubOptions, hostRequest } from "./compose-host-fixture.js";

const SENTINEL_HEADER = "x-compose-host-sentinel";

describe("composeHost", () => {
  let opts: ComposeHostOptions;
  let handle: HostHandle;

  beforeAll(async () => {
    opts = await composeHostStubOptions({
      // (6) the composition seam is applied to the served listener.
      wrapListener: (inner) => (req, res) => {
        res.setHeader(SENTINEL_HEADER, "1");
        inner(req, res);
      },
      // Exposes the host view of /v1/diagnostics/health, where `boot` lives.
      hostOperator: async () => true,
    });
    handle = await composeHost(opts);
  });

  afterAll(async () => {
    await handle.close();
  });

  const get = (path: string) => hostRequest({ port: handle.port, token: handle.token, path });
  const post = (path: string, body: unknown = {}) =>
    hostRequest({ port: handle.port, token: handle.token, method: "POST", path, body });

  it("(1) serves same-origin discovery and writes nothing into the state dir", async () => {
    const res = await hostRequest({ port: handle.port, path: "/__draftmesh/discovery" });
    expect(res.status).toBe(200);
    const payload = JSON.parse(res.body) as Record<string, unknown>;
    expect(payload).toMatchObject({ token: opts.token, sameOrigin: true, port: handle.port });
    // The local daemon wrote a discovery file and a lock here; the hosted
    // composition writes no discovery artefact of any kind.
    const entries = await fsPromises.readdir(opts.stateDir).catch(() => [] as string[]);
    expect(entries.filter((name) => name.startsWith("daemon."))).toEqual([]);
  });

  it("(2) answers GET /v1/cloud/session with the cloud host-kind signal", async () => {
    const res = await get("/v1/cloud/session");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ signedIn: false, host: "cloud" });
  });

  it("(4) GET /v1/info carries no update notice", async () => {
    const res = await get("/v1/info");
    expect(res.status).toBe(200);
    const info = JSON.parse(res.body) as Record<string, unknown>;
    expect(info).not.toHaveProperty("update");
  });

  it("(5) has no folder registry: attach-cloud, adopt-cloud and /v1/conflicts are gone, not hidden", async () => {
    // #1407 Wave D deleted these routes with the local daemon: they fall
    // through to a 404/405, never a 2xx and never a "not on this host" 501.
    const gone = [
      await post("/v1/workspaces/attach-cloud", { cloudWorkspaceId: "ws-x", path: "/tmp/anything" }),
      await post("/v1/workspaces/adopt-cloud", { cloudWorkspaceId: "ws-x", path: "/tmp/anything" }),
      await get("/v1/conflicts/x"),
      await post("/v1/conflicts/c1/resolve", { resolution: {} }),
    ];
    for (const res of gone) {
      expect([404, 405]).toContain(res.status);
      expect(res.body).not.toContain("feature_unavailable");
    }
  });

  it("(6) serves through the caller's wrapListener", async () => {
    const res = await get("/v1/info");
    expect(res.headers[SENTINEL_HEADER]).toBe("1");
  });

  it("(7) stamps listening_at and reattach_completed_at at listen", async () => {
    const res = await get("/v1/diagnostics/health");
    expect(res.status).toBe(200);
    const health = JSON.parse(res.body) as { boot?: Record<string, string | null> };
    expect(health.boot).toBeDefined();
    expect(typeof health.boot?.["listening_at"]).toBe("string");
    expect(typeof health.boot?.["compose_completed_at"]).toBe("string");
    expect(typeof health.boot?.["reattach_completed_at"]).toBe("string");
    expect(health.boot?.["published_at"]).toBeNull();
  });

  it("(8) has no overrides bag and no host-kind option", () => {
    const base = opts;
    // @ts-expect-error — `overrides` is gone; every seam is a flat option.
    const withOverrides: ComposeHostOptions = { ...base, overrides: {} };
    // @ts-expect-error — the host kind is a constant inside composeHost.
    const withHostKind: ComposeHostOptions = { ...base, hostKind: "cloud" };
    expect(withOverrides).toBeDefined();
    expect(withHostKind).toBeDefined();
  });

  it("(9) close() is idempotent", async () => {
    const other = await composeHost(await composeHostStubOptions());
    await Promise.all([other.close(), other.close()]);
    await expect(other.close()).resolves.toBeUndefined();
  });
});
