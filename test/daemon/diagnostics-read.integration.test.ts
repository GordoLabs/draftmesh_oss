/**
 * GET /v1/diagnostics/health + /records against the hosted host (OBS-003).
 *
 * The host view these cases read is the HOST OPERATOR's (issue #240): the
 * operator's answer is the single-host answer byte-for-byte, so each host
 * here is booted with `hostOperator` answering true. The tenant views are
 * pinned in diagnostics-operator-seam.integration.test.ts.
 *
 * What only an integration can answer: that the rich snapshot is served from
 * the TOKEN-GATED route while the unauthenticated `/v1/health` liveness probe
 * is left exactly as it was, that a query's filters and its terminal 400s
 * behave against a ring the daemon itself filled, and that the reads are
 * themselves ordinary logged requests (the story's observability NFR).
 */
import { describe, it, expect, afterEach } from "vitest";
import { writeFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveDeviceId } from "@draftmesh/daemon/host/device-id";
import {
  startHostedTestHost,
  type HostedClient,
  type HostedTestHost,
  type StartHostedTestHostOptions,
} from "./hosted-helpers.js";
import { DIAGNOSTIC_RECORD_KINDS } from "@draftmesh/contracts";

type Host = HostedTestHost;

const openHosts = new Set<Host>();

afterEach(async () => {
  for (const host of openHosts) await host.close();
  openHosts.clear();
});

async function startHost(
  opts?: StartHostedTestHostOptions
): Promise<{ host: Host; client: HostedClient }> {
  const host = await startHostedTestHost({ hostOperator: async () => true, ...opts });
  openHosts.add(host);
  return { host, client: host.client };
}

/**
 * Appends are fire-and-forget, so a test that wants to READ what it just wrote
 * has to give the sink's queue a turn. One macrotask is enough — the queue is a
 * promise chain over a single appendFile.
 */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

type Records = { records: Record<string, unknown>[]; nextCursor: string | null; truncated: boolean };

describe("GET /v1/diagnostics/health", () => {
  it("serves the rich snapshot from in-memory state", async () => {
    const { host, client } = await startHost();

    const res = await client("GET", "/v1/diagnostics/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;

    expect(body["ok"]).toBe(true);
    expect(typeof body["uptime_s"]).toBe("number");
    expect(typeof body["version"]).toBe("string");
    expect(body["apiVersion"]).toBe("1");
    // The host's own persisted id under its state dir.
    expect(body["deviceId"]).toBe(await resolveDeviceId(host.stateDir));
    expect(typeof body["loop_delay_p50_ms"]).toBe("number");
    expect(typeof body["loop_delay_max_ms"]).toBe("number");
    expect(body["rss_bytes"]).toBeGreaterThan(0);
    expect(body["heap_used_bytes"]).toBeGreaterThan(0);
    expect(body["external_bytes"]).toBeGreaterThan(0);
    expect(body["array_buffers_bytes"]).toBeGreaterThanOrEqual(0);
    // No folder registry on a hosted host.
    expect(body["workspaces"]).toEqual([]);
    expect(body["in_flight"]).toEqual([]);
    expect(body["counters"]).toMatchObject({
      server_errors: expect.any(Number),
      slow_requests: expect.any(Number),
      sink_dropped: expect.any(Number),
      // The two the review fix added. `sink_write_failed` is the one counter
      // that survives a dead diagnostics disk — every other signal here is
      // read back out of the ring — and `beacon_rejected` is the only place a
      // client/daemon version skew becomes visible, since a client whose
      // batches are being refused has no channel left to say so.
      sink_write_failed: expect.any(Number),
      beacon_dropped: expect.any(Number),
      beacon_rejected: expect.any(Number),
    });
    // #153: the hosted host holds no device-side cloud binding, so it is
    // honestly incapable — and holds nothing bound, so it is not SHADOWING
    // anything either.
    expect(body["cloud_sync"]).toEqual({ capable: false, bound_workspaces: [] });
  });

  it("leaves the unauthenticated /v1/health liveness probe untouched", async () => {
    const { client } = await startHost();

    const liveness = await client("GET", "/v1/health", undefined, { token: null });
    expect(liveness.status).toBe(200);
    // Still exactly two fields: the desktop shell's boot probe and the
    // droplet's deploy check both poll it without a credential.
    expect(await liveness.json()).toEqual({ ok: true, apiVersion: "1" });
  });

  it("requires the daemon token — a guest's link token is not one", async () => {
    const { client } = await startHost();

    // Guests are excluded STRUCTURALLY, not by a check in the route: a guest
    // holds a link token and its traffic is served by the guest listener at
    // /guest/api/…, which the cloud front listener routes BEFORE the /v1
    // branch (and the /v1 branch then requires a WorkOS session). At the
    // daemon's own gate the same exclusion shows up as this: a credential that
    // is not the daemon token never reaches the route.
    for (const path of ["/v1/diagnostics/health", "/v1/diagnostics/records"]) {
      const res = await client("GET", path, undefined, { token: "guest-link-token" });
      expect(res.status).toBe(401);
      const anonymous = await client("GET", path, undefined, { token: null });
      expect(anonymous.status).toBe(401);
    }
  });

  it("answers 405 for a non-GET", async () => {
    const { client } = await startHost();
    const res = await client("POST", "/v1/diagnostics/health", {});
    expect(res.status).toBe(405);
  });
});

describe("GET /v1/diagnostics/records", () => {
  it("returns the daemon's own request records, newest-first", async () => {
    const { client } = await startHost();

    await client("GET", "/v1/workspaces");
    await client("GET", "/v1/workspaces");
    await settle();

    const res = await client("GET", "/v1/diagnostics/records?kind=request");
    expect(res.status).toBe(200);
    const page = (await res.json()) as Records;

    expect(page.records.length).toBeGreaterThanOrEqual(2);
    expect(page.truncated).toBe(false);
    for (const record of page.records) expect(record["kind"]).toBe("request");
    // Newest-first: the two /v1/workspaces calls are older than this read's
    // own record is, but this read has not been recorded yet — so the two are
    // the newest, most recent first.
    const routes = page.records.map((r) => r["route"]);
    expect(routes[0]).toBe("/v1/workspaces");
    expect(routes[1]).toBe("/v1/workspaces");
  });

  it("is itself a logged request (OBS-001 observability NFR)", async () => {
    const { client } = await startHost();

    await client("GET", "/v1/diagnostics/records");
    await settle();

    const page = (await (
      await client("GET", "/v1/diagnostics/records?kind=request")
    ).json()) as Records;
    expect(page.records.map((r) => r["route"])).toContain("/v1/diagnostics/records");
  });

  it("filters by a repeated and by a comma-listed kind identically", async () => {
    const { client } = await startHost();
    await client("POST", "/v1/diagnostics/events", {
      events: [{ name: "web.transport.failure", at: new Date().toISOString() }],
    });
    await settle();

    const repeated = (await (
      await client("GET", "/v1/diagnostics/records?kind=client&kind=request")
    ).json()) as Records;
    const commaListed = (await (
      await client("GET", "/v1/diagnostics/records?kind=client,request")
    ).json()) as Records;

    expect(repeated.records.length).toBeGreaterThan(0);
    expect(new Set(repeated.records.map((r) => r["kind"]))).toEqual(new Set(["client", "request"]));
    expect(new Set(commaListed.records.map((r) => r["kind"]))).toEqual(
      new Set(["client", "request"])
    );
    // The second read sees one more record than the first — its own. So the
    // assertion is containment, not equality: every record the repeated
    // spelling matched, the comma-listed spelling matched too.
    const later = new Set(commaListed.records.map((r) => r["request_id"]));
    for (const record of repeated.records) expect(later.has(record["request_id"])).toBe(true);
  });

  it("pages with the cursor and reports nextCursor null only when exhausted", async () => {
    const { client } = await startHost();
    for (let i = 0; i < 6; i += 1) await client("GET", "/v1/workspaces");
    await settle();

    const first = (await (
      await client("GET", "/v1/diagnostics/records?kind=request&limit=2")
    ).json()) as Records;
    expect(first.records).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();

    const second = (await (
      await client(
        "GET",
        `/v1/diagnostics/records?kind=request&limit=2&cursor=${encodeURIComponent(
          first.nextCursor as string
        )}`
      )
    ).json()) as Records;
    expect(second.records).toHaveLength(2);
    // No overlap between pages.
    const ids = new Set(first.records.map((r) => r["request_id"]));
    for (const record of second.records) expect(ids.has(record["request_id"])).toBe(false);
  });

  it("answers empty for a `since` in the future", async () => {
    const { client } = await startHost();
    await client("GET", "/v1/workspaces");
    await settle();

    const page = (await (
      await client("GET", "/v1/diagnostics/records?since=2099-01-01T00:00:00.000Z")
    ).json()) as Records;
    expect(page).toEqual({ records: [], nextCursor: null, truncated: false });
  });

  it("answers 200 empty on a daemon whose ring does not exist yet", async () => {
    // A fresh state dir whose logs/ has not been created — the sink makes it
    // lazily on the first append, and the very first request record lands
    // AFTER this response is written.
    const { host, client } = await startHost();
    const res = await client("GET", "/v1/diagnostics/records");
    expect(res.status).toBe(200);
    const page = (await res.json()) as Records;
    expect(page.truncated).toBe(false);
    void host;
  });

  it("400s an unknown kind rather than answering an empty page", async () => {
    const { client } = await startHost();
    const res = await client("GET", "/v1/diagnostics/records?kind=eror");
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(String(body["detail"])).toContain(DIAGNOSTIC_RECORD_KINDS.join("|"));
  });

  it("400s an unknown query param, a bad `since`, a bad `limit` and a bad cursor", async () => {
    const { client } = await startHost();

    for (const query of [
      "?nope=1",
      "?since=yesterday",
      "?limit=0",
      "?limit=abc",
      "?cursor=not-a-cursor",
    ]) {
      const res = await client("GET", `/v1/diagnostics/records${query}`);
      expect(res.status, query).toBe(400);
    }
  });

  it("clamps an over-cap limit instead of rejecting it", async () => {
    const { client } = await startHost();
    const res = await client("GET", "/v1/diagnostics/records?limit=100000");
    expect(res.status).toBe(200);
  });

  it("skips a corrupt line rather than 500ing", async () => {
    const { host, client } = await startHost();
    mkdirSync(host.logsDir, { recursive: true });
    writeFileSync(
      join(host.logsDir, "diagnostics-1.jsonl"),
      [
        JSON.stringify({ v: 1, ts: "2026-07-31T12:00:00.000Z", kind: "error", name: "Boom" }),
        '{"v":1,"ts":"2026-07-31T12:00:01.000Z","kind":"err',
        JSON.stringify({ v: 1, ts: "2026-07-31T12:00:02.000Z", kind: "error", name: "Bang" }),
      ].join("\n") + "\n"
    );

    const res = await client("GET", "/v1/diagnostics/records?kind=error");
    expect(res.status).toBe(200);
    const page = (await res.json()) as Records;
    expect(page.records.map((r) => r["name"])).toEqual(["Bang", "Boom"]);
  });
});

/**
 * CPU profiles (issue #236).
 *
 * What only an integration can answer: that the profiler's own file-name
 * grammar is what the door lists and what it accepts as a name — so a stray
 * `notes.txt` sitting in the same directory is neither listed nor fetchable,
 * and a traversal attempt is not-found before any filesystem call rather than
 * a sanitizer's near-miss; that the fetch answers the EXACT bytes under the
 * save-me-don't-render-me header set; and that the fetch is itself an ordinary
 * logged request, templated (`/v1/diagnostics/profiles/*`) so a profile name
 * never lands verbatim in the ring.
 */
describe("GET /v1/diagnostics/profiles (issue #236)", () => {
  const WATCHDOG = "cpu-2026-09-06T12-34-56-789Z-watchdog.cpuprofile";
  const SIGNAL = "cpu-2026-09-05T01-02-03-004Z-signal.cpuprofile";
  const LEGACY = "cpu-2026-09-04T08-00-00-000Z.cpuprofile";

  const WATCHDOG_BODY = JSON.stringify({ nodes: [], samples: [1], timeDeltas: [] });
  const SIGNAL_BODY = JSON.stringify({ nodes: [], samples: [2], timeDeltas: [] });
  const LEGACY_BODY = JSON.stringify({ nodes: [], samples: [3], timeDeltas: [] });

  /**
   * A capture with a PERFECTLY VALID profile name, planted one level ABOVE the
   * profiles dir (and a copy one level below it). Both are what make the
   * traversal cases discriminating: the grammar accepts these names, the files
   * are really there, and the only thing between the request and their bytes is
   * the route's refusal to treat a segment containing `/` as a name. A test
   * that escapes toward a file that does not exist proves nothing.
   */
  const ESCAPED = "cpu-2026-09-03T00-00-00-000Z-signal.cpuprofile";
  const ESCAPED_BODY = JSON.stringify({ nodes: [], samples: [99], timeDeltas: [] });

  /** A state dir whose `profiles/` already holds the three captures plus a decoy. */
  function seedStateDir(): string {
    const stateDir = mkdtempSync(join(tmpdir(), "dm-236-profiles-"));
    const dir = join(stateDir, "profiles");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, WATCHDOG), WATCHDOG_BODY);
    writeFileSync(join(dir, SIGNAL), SIGNAL_BODY);
    writeFileSync(join(dir, LEGACY), LEGACY_BODY);
    // Not a profile name, so not a resource: neither listed nor fetchable.
    writeFileSync(join(dir, "notes.txt"), "an operator left this here");
    writeFileSync(join(stateDir, ESCAPED), ESCAPED_BODY);
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "sub", WATCHDOG), ESCAPED_BODY);
    return stateDir;
  }

  type Listing = {
    profiles: { name: string; size_bytes: number; trigger: string; captured_at: string }[];
  };

  it("lists nothing on a daemon that has never captured a profile", async () => {
    // No `profiles/` directory at all — the normal state of a healthy daemon,
    // and it must read as an empty list rather than an error.
    const { client } = await startHost();
    const res = await client("GET", "/v1/diagnostics/profiles");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ profiles: [] });
  });

  it("lists the captures newest first, with the trigger and instant read out of the name", async () => {
    const { client } = await startHost({ stateDir: seedStateDir() });

    const res = await client("GET", "/v1/diagnostics/profiles");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Listing;

    expect(body.profiles).toEqual([
      {
        name: WATCHDOG,
        size_bytes: Buffer.byteLength(WATCHDOG_BODY),
        trigger: "watchdog",
        captured_at: "2026-09-06T12:34:56.789Z",
      },
      {
        name: SIGNAL,
        size_bytes: Buffer.byteLength(SIGNAL_BODY),
        trigger: "signal",
        captured_at: "2026-09-05T01:02:03.004Z",
      },
      // Written before the trigger suffix existed: still a profile, honestly
      // labelled `unknown` rather than guessed at.
      {
        name: LEGACY,
        size_bytes: Buffer.byteLength(LEGACY_BODY),
        trigger: "unknown",
        captured_at: "2026-09-04T08:00:00.000Z",
      },
    ]);
    expect(JSON.stringify(body)).not.toContain("notes.txt");
  });

  it("serves one profile's exact bytes as a saved attachment", async () => {
    const { client } = await startHost({ stateDir: seedStateDir() });

    const res = await client("GET", `/v1/diagnostics/profiles/${SIGNAL}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("content-length")).toBe(String(Buffer.byteLength(SIGNAL_BODY)));
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    // DevTools opens the SAVED file by name, so the name has to survive the
    // download — and the browser must not render it inline.
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="${SIGNAL}"`);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-request-id")).toBeTruthy();
    expect(await res.text()).toBe(SIGNAL_BODY);
  });

  it("answers not_found for an unknown name, a non-profile file and a traversal, and 405 for a write", async () => {
    const { client } = await startHost({ stateDir: seedStateDir() });

    for (const path of [
      // Grammatical, but no such capture.
      "/v1/diagnostics/profiles/cpu-2026-01-01T00-00-00-000Z-watchdog.cpuprofile",
      // Present in the directory, but not a profile name.
      "/v1/diagnostics/profiles/notes.txt",
      // Traversal, encoded so the URL parser cannot normalize it away — and
      // aimed at a real file with a real profile name, so only the refusal can
      // be what produces the 404.
      `/v1/diagnostics/profiles/..%2F${ESCAPED}`,
      // A nested segment is not a name either, and this one exists too.
      `/v1/diagnostics/profiles/sub/${WATCHDOG}`,
    ]) {
      const res = await client("GET", path);
      expect(res.status, path).toBe(404);
      // Not the file: the envelope, and none of the download headers.
      expect(res.headers.get("content-disposition"), path).toBeNull();
      const text = await res.text();
      expect(text, path).not.toContain(ESCAPED_BODY);
      expect((JSON.parse(text) as Record<string, unknown>)["code"], path).toBe("not_found");
    }

    const written = await client("POST", "/v1/diagnostics/profiles", {});
    expect(written.status).toBe(405);
  });

  it("requires the daemon token, exactly like its health and records siblings", async () => {
    const { client } = await startHost({ stateDir: seedStateDir() });

    for (const path of ["/v1/diagnostics/profiles", `/v1/diagnostics/profiles/${WATCHDOG}`]) {
      const anonymous = await client("GET", path, undefined, { token: null });
      expect(anonymous.status, path).toBe(401);
      const wrong = await client("GET", path, undefined, { token: "guest-link-token" });
      expect(wrong.status, path).toBe(401);
    }
  });

  it("records a fetch under one template, never under the profile's name", async () => {
    const { client } = await startHost({ stateDir: seedStateDir() });

    await client("GET", `/v1/diagnostics/profiles/${WATCHDOG}`);
    await settle();

    const page = (await (
      await client("GET", "/v1/diagnostics/records?kind=request")
    ).json()) as Records;
    // Newest-first, and the fetch is the newest request logged so far.
    expect(page.records[0]?.["route"]).toBe("/v1/diagnostics/profiles/*");
    expect(page.records[0]?.["status"]).toBe(200);
    expect(JSON.stringify(page.records)).not.toContain(WATCHDOG);
  });
});
