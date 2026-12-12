// ---------------------------------------------------------------------------
// The host-operator seam behind `GET /v1/diagnostics/*` on a multi-tenant
// host (issue #240, specs/operator-diagnostics-design.md D3/D4, invariants
// 2–6 at the seam level).
//
// The real cloud composition wires `deps.hostOperator` to a Postgres read, and
// test/daemon/diagnostics-tenancy.integration.test.ts drives THAT end to end.
// This suite pins the ROUTE's contract against the seam itself, with no
// database: the hosted test host (#1407 Wave D) composes the cloud host's
// `composeHost` with its session-header principal, so it routes the
// diagnostics doors exactly as the cloud host does, and the seam can be made
// to throw, answer true, answer false, or be absent.
//
// The one thing only this suite can prove cheaply is invariant 5 — FAIL
// CLOSED: a seam that throws yields the tenant answer, never a 500 and never
// the host view, and the lookup-error counter is what says the door degraded.
// ---------------------------------------------------------------------------

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getCount } from "@draftmesh/platform/obs/metrics";
import { defaultCpuProfileDir } from "@draftmesh/daemon/obs/cpu-profile";
import type { DocAccessContext } from "@draftmesh/engine/docs/doc-store";
import { startHostedTestHost, type HostedTestHost } from "./hosted-helpers.js";

const ORG = "org_01OPERATORSEAMORGAAAAAAAAA";
const USER = "workos_user_operator";
const PROFILE_NAME = "cpu-2026-09-15T10-00-00-000Z-watchdog.cpuprofile";
const SENTINEL = "operator-seam-sentinel-do-not-disclose";

let host: HostedTestHost | null = null;

afterEach(async () => {
  if (host !== null) await host.close();
  host = null;
});

async function boot(
  hostOperator: ((ctx: DocAccessContext) => Promise<boolean>) | undefined
): Promise<HostedTestHost> {
  host = await startHostedTestHost({
    ...(hostOperator !== undefined ? { hostOperator } : {}),
  });
  // A real profile in the directory the composition reads, so a 403 is a
  // refusal and a 200 is the bytes — never a 404 in disguise.
  const dir = defaultCpuProfileDir(host.stateDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, PROFILE_NAME),
    JSON.stringify({ nodes: [{ id: 1, callFrame: { functionName: SENTINEL } }], samples: [1] }),
    "utf8"
  );
  return host;
}

/** A GET as a verified session — the headers the cloud front listener would stamp. */
async function asSession(
  h: HostedTestHost,
  path: string,
  session: { principal?: string; org?: string } = { principal: USER, org: ORG }
): Promise<Response> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${h.token}`,
    origin: h.allowedOrigin,
  };
  // An EMPTY principal header, not an absent one: the test host's front
  // listener stand-in fills an absent header with its default caller.
  headers["x-dm-principal-id"] = session.principal ?? "";
  if (session.org !== undefined) headers["x-dm-principal-org"] = session.org;
  return fetch(`${h.base}${path}`, { method: "GET", headers });
}

const HOST_ONLY_HEALTH_FIELDS = ["workspaces", "in_flight", "rss_bytes", "deviceId", "counters"];

describe("hostOperator seam: an operator is served the host view (invariants 2, 3)", () => {
  it("serves full health, the unfiltered ring and the profiles, each stamped x-dm-host-operator", async () => {
    const seen: DocAccessContext[] = [];
    const h = await boot(async (ctx) => {
      seen.push(ctx);
      return true;
    });

    const health = await asSession(h, "/v1/diagnostics/health");
    expect(health.status).toBe(200);
    expect(health.headers.get("x-dm-host-operator")).toBe("1");
    const snapshot = (await health.json()) as Record<string, unknown>;
    for (const field of HOST_ONLY_HEALTH_FIELDS) expect(snapshot[field], field).toBeDefined();

    const records = await asSession(h, "/v1/diagnostics/records?limit=10");
    expect(records.status).toBe(200);
    expect(records.headers.get("x-dm-host-operator")).toBe("1");

    const listing = await asSession(h, "/v1/diagnostics/profiles");
    expect(listing.status).toBe(200);
    expect(listing.headers.get("x-dm-host-operator")).toBe("1");
    const body = (await listing.json()) as { profiles: { name: string }[] };
    expect(body.profiles.map((p) => p.name)).toContain(PROFILE_NAME);

    const file = await asSession(h, `/v1/diagnostics/profiles/${PROFILE_NAME}`);
    expect(file.status).toBe(200);
    expect(file.headers.get("x-dm-host-operator")).toBe("1");
    expect(file.headers.get("content-disposition")).toBe(`attachment; filename="${PROFILE_NAME}"`);
    expect(await file.text()).toContain(SENTINEL);

    // The seam is handed the verified session context, per request, no cache.
    expect(seen.length).toBe(4);
    for (const ctx of seen) {
      expect(ctx.principalId).toBe(USER);
      expect(ctx.organizationId).toBe(ORG);
    }
  });

  it("is consulted BEFORE the org requirement: an org-less operator session is served", async () => {
    // A personal (org-less) session is a valid identity post-MT-003, and a
    // non-operator one 500s at this door today (a pre-existing invariant the
    // spec leaves alone). The operator check precedes that requirement.
    const h = await boot(async () => true);
    const res = await asSession(h, "/v1/diagnostics/health", { principal: USER });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-dm-host-operator")).toBe("1");
  });

  it("a seam that answers false serves the tenant view with no header", async () => {
    const h = await boot(async () => false);
    const health = await asSession(h, "/v1/diagnostics/health");
    expect(health.status).toBe(200);
    expect(health.headers.get("x-dm-host-operator")).toBeNull();
    const snapshot = (await health.json()) as Record<string, unknown>;
    expect(Object.keys(snapshot).sort()).toEqual(["apiVersion", "ok", "uptime_s"]);

    const listing = await asSession(h, "/v1/diagnostics/profiles");
    expect(listing.status).toBe(403);
    expect(await listing.text()).not.toContain(PROFILE_NAME);
  });

  it("a multi-tenant host with NO seam is the tenant view for everyone", async () => {
    const h = await boot(undefined);
    const health = await asSession(h, "/v1/diagnostics/health");
    expect(health.status).toBe(200);
    expect(health.headers.get("x-dm-host-operator")).toBeNull();
    expect(Object.keys((await health.json()) as object).sort()).toEqual([
      "apiVersion",
      "ok",
      "uptime_s",
    ]);
    expect((await asSession(h, `/v1/diagnostics/profiles/${PROFILE_NAME}`)).status).toBe(403);
  });
});

describe("hostOperator seam: fail closed (invariant 5)", () => {
  it("a throwing seam yields the tenant answer — never a 500, never the host view — and moves the counter", async () => {
    const before = getCount("diagnostics.operator.lookup_error");
    const h = await boot(async () => {
      throw new Error("registry unreachable");
    });

    const health = await asSession(h, "/v1/diagnostics/health");
    expect(health.status).toBe(200);
    expect(health.headers.get("x-dm-host-operator")).toBeNull();
    expect(Object.keys((await health.json()) as object).sort()).toEqual([
      "apiVersion",
      "ok",
      "uptime_s",
    ]);

    const listing = await asSession(h, "/v1/diagnostics/profiles");
    expect(listing.status).toBe(403);
    expect(await listing.text()).not.toContain(SENTINEL);

    const file = await asSession(h, `/v1/diagnostics/profiles/${PROFILE_NAME}`);
    expect(file.status).toBe(403);
    expect(await file.text()).not.toContain(SENTINEL);

    expect(getCount("diagnostics.operator.lookup_error") - before).toBe(3);
  });

  it("a throwing seam on an org-less session keeps the pre-existing 500, not the host view", async () => {
    const h = await boot(async () => {
      throw new Error("registry unreachable");
    });
    const res = await asSession(h, "/v1/diagnostics/health", { principal: USER });
    expect(res.status).toBe(500);
    expect(res.headers.get("x-dm-host-operator")).toBeNull();
  });
});

describe("hostOperator seam: the verified-session invariant still runs first", () => {
  it("never consults the seam for a request with no principal header", async () => {
    let consulted = 0;
    const h = await boot(async () => {
      consulted += 1;
      return true;
    });
    const res = await asSession(h, "/v1/diagnostics/health", {});
    expect(res.status).toBe(500);
    expect(consulted).toBe(0);
  });
});
