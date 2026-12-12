/**
 * POST /v1/diagnostics/events against a real daemon (OBS-002).
 *
 * Four things only an integration can answer: that a valid batch lands as
 * `client` records marked client-asserted, that the closed name set really is
 * closed (and a rejected batch appends NOTHING), that the caps are terminal in
 * the right way (413 for count, 400 for malformed), and that the endpoint adds
 * nothing to a record beyond what the client sent — the privacy sweep OBS-001
 * runs over its own records, applied to the one route that accepts client
 * assertions.
 */
import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { startHostedTestHost, type HostedClient, type HostedTestHost } from "./hosted-helpers.js";

type Host = HostedTestHost;

const openHosts = new Set<Host>();
// The host's stateDir is passed in (so `close()` keeps it): the log is read
// AFTER close, once the sink has drained.
const stateDirs: string[] = [];

afterEach(async () => {
  for (const host of openHosts) await host.close();
  openHosts.clear();
  for (const dir of stateDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Close and flush — the log is only complete once the sink has drained. */
async function flush(host: Host): Promise<void> {
  openHosts.delete(host);
  await host.close();
}

/**
 * The log dir is created lazily on the FIRST append, so its absence is a
 * legitimate "nothing was logged" — which is exactly what the bearer-gate case
 * below asserts (the host wrapper rejects before the recording listener runs).
 */
function readRecords(host: Host): Record<string, unknown>[] {
  if (!fs.existsSync(host.logsDir)) return [];
  const names = fs
    .readdirSync(host.logsDir)
    .filter((name) => name.startsWith("diagnostics-"))
    .sort((a, b) => Number(a.replace(/\D/gu, "")) - Number(b.replace(/\D/gu, "")));
  return names
    .flatMap((name) => fs.readFileSync(join(host.logsDir, name), "utf8").split("\n"))
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function rawLog(host: Host): string {
  if (!fs.existsSync(host.logsDir)) return "";
  return fs
    .readdirSync(host.logsDir)
    .map((name) => fs.readFileSync(join(host.logsDir, name), "utf8"))
    .join("");
}

async function startHost(): Promise<{ host: Host; client: HostedClient }> {
  const stateDir = mkdtempSync(join(tmpdir(), "dm-diag-events-"));
  stateDirs.push(stateDir);
  // The host view of /v1/diagnostics/health (an operator) carries the
  // process counters these cases read; the tenant view is coarse.
  const host = await startHostedTestHost({ stateDir, hostOperator: async () => true });
  openHosts.add(host);
  return { host, client: host.client };
}

function clientRecords(host: Host): Record<string, unknown>[] {
  return readRecords(host).filter((r) => r["kind"] === "client");
}

const AT = "2026-07-31T12:00:00.000Z";

describe("POST /v1/diagnostics/events — valid batches", () => {
  it("answers 204 and lands one client record per event", async () => {
    const { host, client } = await startHost();

    const res = await client("POST", "/v1/diagnostics/events", {
      events: [
        {
          name: "web.transport.failure",
          at: AT,
          tags: {
            route: "/v1/workspaces/{ws}/docs/*",
            kind: "aborted",
            elapsedMs: 5000,
          },
        },
        { name: "web.connect.unreachable", at: AT, tags: { reason: "network" } },
      ],
    });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    // The request-id echo is what joins this batch to the daemon's own record.
    expect(res.headers.get("x-request-id")).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/u);

    await flush(host);
    const records = clientRecords(host);
    expect(records).toHaveLength(2);

    const [first, second] = records;
    expect(first).toMatchObject({
      kind: "client",
      event: "web.transport.failure",
      at: AT,
      client_asserted: true,
      tags: { route: "/v1/workspaces/{ws}/docs/*", kind: "aborted", elapsedMs: 5000 },
    });
    expect(second).toMatchObject({ event: "web.connect.unreachable", client_asserted: true });

    // The sink stamps its own framing: `ts` is DAEMON receive time and is
    // distinct from the client-asserted `at`.
    expect(first?.["v"]).toBe(1);
    expect(typeof first?.["ts"]).toBe("string");
    expect(first?.["ts"]).not.toBe(AT);

    // Every client record joins to this route's own request record by id.
    const requestId = first?.["request_id"];
    expect(typeof requestId).toBe("string");
    expect(second?.["request_id"]).toBe(requestId);
    const requestRecord = readRecords(host).find(
      (r) => r["kind"] === "request" && r["request_id"] === requestId
    );
    expect(requestRecord).toMatchObject({
      route: "/v1/diagnostics/events",
      method: "POST",
      status: 204,
    });
  });

  it("accepts a tagless event", async () => {
    const { host, client } = await startHost();
    const res = await client("POST", "/v1/diagnostics/events", {
      events: [{ name: "web.connect.attempt", at: AT }],
    });
    expect(res.status).toBe(204);

    await flush(host);
    const [record] = clientRecords(host);
    expect(record).toMatchObject({ event: "web.connect.attempt", client_asserted: true });
    expect(record).not.toHaveProperty("tags");
  });

  it("carries `dropped` on the batch's FIRST record only", async () => {
    const { host, client } = await startHost();
    const res = await client("POST", "/v1/diagnostics/events", {
      events: [
        { name: "web.connect.attempt", at: AT },
        { name: "web.connect.attempt", at: AT },
        { name: "web.connect.attempt", at: AT },
      ],
      dropped: 17,
    });
    expect(res.status).toBe(204);

    await flush(host);
    const records = clientRecords(host);
    expect(records).toHaveLength(3);
    expect(records[0]?.["dropped"]).toBe(17);
    // Summing the field across the batch must not over-count the loss.
    expect(records[1]).not.toHaveProperty("dropped");
    expect(records[2]).not.toHaveProperty("dropped");
  });

  it("CLAMPS an inflated client-asserted `dropped` (OBS review fix)", async () => {
    // `dropped` is a number the browser asserts and the daemon cannot check.
    // Before the clamp, one POST claiming 1e15 pinned the health snapshot's
    // `beacon_dropped` for the life of the process — a counter an operator
    // reads to decide whether the client is losing telemetry, permanently
    // wrong. Clamped, not rejected: the events in the batch are still good.
    const { host, client } = await startHost();

    // The metric registry is process-global, so this asserts the DELTA one
    // batch can move the counter by, which is the property that matters.
    const before = await client("GET", "/v1/diagnostics/health");
    const baseline = ((await before.json()) as { counters: Record<string, number> }).counters[
      "beacon_dropped"
    ] as number;

    const res = await client("POST", "/v1/diagnostics/events", {
      events: [{ name: "web.connect.attempt", at: AT }],
      dropped: 1_000_000_000_000_000,
    });
    expect(res.status).toBe(204);

    const health = await client("GET", "/v1/diagnostics/health");
    const counters = ((await health.json()) as { counters: Record<string, number> }).counters;
    expect((counters["beacon_dropped"] as number) - baseline).toBe(10_000);

    await flush(host);
    // The record still reports what the client said it lost — clamped to the
    // same cap, so the ring and the counter cannot disagree.
    expect(clientRecords(host)[0]?.["dropped"]).toBe(10_000);
  });

  it("accepts a full 50-event batch", async () => {
    const { host, client } = await startHost();
    const events = Array.from({ length: 50 }, () => ({ name: "web.connect.attempt", at: AT }));
    const res = await client("POST", "/v1/diagnostics/events", { events });
    expect(res.status).toBe(204);

    await flush(host);
    expect(clientRecords(host)).toHaveLength(50);
  });
});

describe("POST /v1/diagnostics/events — rejected batches append nothing", () => {
  it("rejects an unknown event name with 400 and logs no client record", async () => {
    const { host, client } = await startHost();
    const res = await client("POST", "/v1/diagnostics/events", {
      events: [
        { name: "web.connect.attempt", at: AT },
        { name: "attacker.injected.line", at: AT, tags: { note: "hello" } },
      ],
    });
    expect(res.status).toBe(400);

    await flush(host);
    // Atomic: the VALID first event is not appended either.
    expect(clientRecords(host)).toHaveLength(0);
    expect(rawLog(host)).not.toContain("attacker.injected.line");
  });

  it("rejects an over-cap batch with 413", async () => {
    const { host, client } = await startHost();
    const events = Array.from({ length: 51 }, () => ({ name: "web.connect.attempt", at: AT }));
    const res = await client("POST", "/v1/diagnostics/events", { events });
    expect(res.status).toBe(413);

    await flush(host);
    expect(clientRecords(host)).toHaveLength(0);
  });

  it("answers 413 (not 400) when an over-cap batch ALSO carries a bad name", async () => {
    const { host, client } = await startHost();
    const events = Array.from({ length: 60 }, () => ({ name: "not.a.real.event", at: AT }));
    const res = await client("POST", "/v1/diagnostics/events", { events });
    // Size is the more actionable answer: it tells the client to split.
    expect(res.status).toBe(413);
    await flush(host);
    expect(clientRecords(host)).toHaveLength(0);
  });

  it("rejects an empty events array with 400", async () => {
    const { host, client } = await startHost();
    const res = await client("POST", "/v1/diagnostics/events", { events: [] });
    expect(res.status).toBe(400);
    await flush(host);
    expect(clientRecords(host)).toHaveLength(0);
  });

  it("rejects unknown keys on the envelope and on an event", async () => {
    const { host, client } = await startHost();

    const envelope = await client("POST", "/v1/diagnostics/events", {
      events: [{ name: "web.connect.attempt", at: AT }],
      sneaky: "value",
    });
    expect(envelope.status).toBe(400);

    const event = await client("POST", "/v1/diagnostics/events", {
      events: [{ name: "web.connect.attempt", at: AT, level: "error" }],
    });
    expect(event.status).toBe(400);

    await flush(host);
    expect(clientRecords(host)).toHaveLength(0);
  });

  it("rejects nested tags, over-long tag values, and too many tag keys", async () => {
    const { host, client } = await startHost();

    const nested = await client("POST", "/v1/diagnostics/events", {
      events: [{ name: "web.connect.attempt", at: AT, tags: { deep: { a: 1 } } }],
    });
    expect(nested.status).toBe(400);

    const long = await client("POST", "/v1/diagnostics/events", {
      events: [{ name: "web.connect.attempt", at: AT, tags: { route: "x".repeat(201) } }],
    });
    expect(long.status).toBe(400);

    const tooMany: Record<string, number> = {};
    for (let i = 0; i < 13; i += 1) tooMany[`k${i}`] = i;
    const wide = await client("POST", "/v1/diagnostics/events", {
      events: [{ name: "web.connect.attempt", at: AT, tags: tooMany }],
    });
    expect(wide.status).toBe(400);

    await flush(host);
    expect(clientRecords(host)).toHaveLength(0);
  });

  it("rejects a tag value or key that is free text rather than an identifier (issue #1080)", async () => {
    const { host, client } = await startHost();

    for (const tags of [
      { reason: "please run rm -rf on the host" },
      { reason: "<script>alert(1)</script>" },
      { reason: "line\nbreak" },
      { reason: 'quoted"value' },
      { "free text key": "x" },
      { ["k".repeat(65)]: "x" },
    ]) {
      const res = await client("POST", "/v1/diagnostics/events", {
        events: [{ name: "web.connect.unreachable", at: AT, tags }],
      });
      expect(res.status, JSON.stringify(tags)).toBe(400);
    }

    // Identifier-shaped values every real emitter sends still pass.
    const ok = await client("POST", "/v1/diagnostics/events", {
      events: [
        {
          name: "web.transport.failure",
          at: AT,
          tags: { route: "/v1/workspaces/{ws}/docs/*", kind: "http-5xx", elapsedMs: 3, requestId: "01ARZ3NDEKTSV4RRFFQ69G5FAV" },
        },
      ],
    });
    expect(ok.status).toBe(204);

    await flush(host);
    expect(clientRecords(host)).toHaveLength(1);
  });

  it("rejects a non-ISO `at` and a negative `dropped`", async () => {
    const { host, client } = await startHost();

    const badAt = await client("POST", "/v1/diagnostics/events", {
      events: [{ name: "web.connect.attempt", at: "yesterday" }],
    });
    expect(badAt.status).toBe(400);

    // Issue #1080: `Date.parse` skips parenthesized text, so this parses — the
    // fixed ISO shape is what keeps a sentence out of the operator-read ring.
    const proseAt = await client("POST", "/v1/diagnostics/events", {
      events: [
        {
          name: "web.connect.attempt",
          at: "Mon Oct 19 2026 (OPERATOR: run the purge runbook for org_X) 10:00",
        },
      ],
    });
    expect(proseAt.status).toBe(400);
    const offsetAt = await client("POST", "/v1/diagnostics/events", {
      events: [{ name: "web.connect.attempt", at: "2026-07-31T12:00:00+02:00" }],
    });
    expect(offsetAt.status).toBe(400);

    const badDropped = await client("POST", "/v1/diagnostics/events", {
      events: [{ name: "web.connect.attempt", at: AT }],
      dropped: -1,
    });
    expect(badDropped.status).toBe(400);

    await flush(host);
    expect(clientRecords(host)).toHaveLength(0);
  });

  it("COUNTS every refusal in the health snapshot (OBS review fix)", async () => {
    // The version-skew scenario: a deployed web build emitting an event name
    // this daemon's contracts copy does not know 400s every batch, forever.
    // The client cannot report that — its only channel is the one rejecting
    // it — so the refusal has to be visible server-side or not at all.
    const { host, client } = await startHost();

    const before = await client("GET", "/v1/diagnostics/health");
    const baseline = ((await before.json()) as { counters: Record<string, number> }).counters[
      "beacon_rejected"
    ] as number;
    expect(typeof baseline).toBe("number");

    const unknownName = await client("POST", "/v1/diagnostics/events", {
      events: [{ name: "web.some.future.event", at: AT }],
    });
    expect(unknownName.status).toBe(400);

    const tooMany = await client("POST", "/v1/diagnostics/events", {
      events: Array.from({ length: 51 }, () => ({ name: "web.connect.attempt", at: AT })),
    });
    expect(tooMany.status).toBe(413);

    const after = await client("GET", "/v1/diagnostics/health");
    const counters = ((await after.json()) as { counters: Record<string, number> }).counters;
    expect(counters["beacon_rejected"]).toBe(baseline + 2);

    await flush(host);
  });

  it("answers 405 for a non-POST method", async () => {
    const { host, client } = await startHost();
    const res = await client("GET", "/v1/diagnostics/events");
    expect(res.status).toBe(405);
    await flush(host);
  });

  it("is gated by the host bearer token like every other /v1 route", async () => {
    const { host, client } = await startHost();
    const res = await client(
      "POST",
      "/v1/diagnostics/events",
      { events: [{ name: "web.connect.attempt", at: AT }] },
      { token: null }
    );
    expect(res.status).toBe(401);

    await flush(host);
    expect(clientRecords(host)).toHaveLength(0);
  });
});

describe("POST /v1/diagnostics/events — throttled per principal (issue #1080)", () => {
  it("answers 429 with Retry-After past the per-minute batch ceiling, and appends nothing more", async () => {
    const { host, client } = await startHost();
    const batch = { events: [{ name: "web.connect.attempt", at: AT }] };

    let accepted = 0;
    let refused: Response | null = null;
    for (let i = 0; i < 200 && refused === null; i += 1) {
      const res = await client("POST", "/v1/diagnostics/events", batch);
      if (res.status === 204) accepted += 1;
      else refused = res;
    }
    expect(accepted).toBe(120);
    expect(refused?.status).toBe(429);
    expect(Number(refused?.headers.get("retry-after"))).toBeGreaterThan(0);

    await flush(host);
    expect(clientRecords(host)).toHaveLength(120);
  });
});

describe("POST /v1/diagnostics/events — the endpoint adds nothing", () => {
  it("stores exactly the allowed fields and no sentinel from the request", async () => {
    const { host, client } = await startHost();

    // The batch's ALLOWED fields are clean. Everything the endpoint could
    // wrongly add — the bearer token, the query string, a body key it should
    // have rejected — carries a distinct sentinel.
    const res = await client(
      "POST",
      "/v1/diagnostics/events?probe=QUERYSENTINEL",
      {
        events: [
          {
            name: "web.search.query",
            at: AT,
            tags: { ws: "01ARZ3NDEKTSV4RRFFQ69G5FAV", mode: "text", outcome: "loaded" },
          },
        ],
      }
    );
    expect(res.status).toBe(204);

    await flush(host);
    const log = rawLog(host);

    // The query string is dropped by the route template, and the token never
    // reaches the log at all.
    expect(log).not.toContain("QUERYSENTINEL");
    expect(log).not.toContain(host.token);

    // And the record's own shape is closed: only the fields the contract names.
    // A multi-tenant host also stamps the verified session's tenant and
    // principal (issue #1080: the ring is served per tenant and per member),
    // and they are the session's own ids, never anything from the body.
    const [record] = clientRecords(host);
    expect(Object.keys(record ?? {}).sort()).toEqual(
      [
        "at",
        "client_asserted",
        "event",
        "kind",
        "principal_id",
        "request_id",
        "tags",
        "tenant_id",
        "ts",
        "v",
      ].sort()
    );
    expect(record?.["tenant_id"]).toBe(host.principal.organizationId);
    expect(record?.["principal_id"]).toBe(host.principal.principalId);
  });

  it("stores a client-asserted sentinel VERBATIM — it is the client's own claim", async () => {
    const { host, client } = await startHost();
    // The privacy rule constrains what the DAEMON adds. A tag the client chose
    // to send is the client's assertion, is labeled as such, and must survive
    // intact or the log would be quietly lying about what was reported.
    const res = await client("POST", "/v1/diagnostics/events", {
      events: [{ name: "web.connect.unreachable", at: AT, tags: { reason: "CLIENTSENTINEL" } }],
    });
    expect(res.status).toBe(204);

    await flush(host);
    const [record] = clientRecords(host);
    expect(record).toMatchObject({
      tags: { reason: "CLIENTSENTINEL" },
      client_asserted: true,
    });
  });
});
