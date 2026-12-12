/**
 * The evidence chain OBS-003 exists to produce, without the model.
 *
 * The motivating incident (2026-07-31) was a 58-second cold semantic build that
 * was invisible: nothing in a request record named it, and a human had to
 * reproduce the bug from scratch to find it. The epic's exit gate proves an
 * AGENT can now name it instead — `get_health` during the build, then
 * `/v1/diagnostics/records` after, and the two together say what happened.
 *
 * That gate needs the real model, so it lives env-gated in
 * ./obs-003-exit-gate.model.test.ts. THIS file proves the same evidence chain
 * with a stubbed slow searcher, so the structure is regression-tested on every
 * run:
 *
 *   1. health names the in-flight build WHILE it runs,
 *   2. the slow search leaves a record marked slow with a real duration,
 *   3. requests made concurrently with the build leave their own records with
 *      their own durations, and
 *   4. every record carries the request_id that lets the two be correlated —
 *      including a browser beacon reporting what the user's side felt.
 *
 * It asserts the evidence STRUCTURE, not starvation: since the 096486c fix the
 * concurrent requests stay fast, and a test that required them to be slow would
 * be asserting the bug.
 */
import { describe, it, expect, afterEach } from "vitest";
import type { SearchHit } from "@draftmesh/contracts";
import type {
  SemanticSearcher,
  SemanticSearchResult,
  SemanticSweepStatus,
} from "@draftmesh/engine/docs/search";
import type { DocResult } from "@draftmesh/engine/docs/doc-store";
import { startHostedTestHost, type HostedClient, type HostedTestHost } from "./hosted-helpers.js";

type Host = HostedTestHost;
type Records = { records: Record<string, unknown>[]; nextCursor: string | null; truncated: boolean };

const SLOW_MS = 20;
const DOC_COUNT = 30;

interface BuildingSearcher extends SemanticSearcher {
  /** Resolves once the daemon has actually entered the stubbed build. */
  started: Promise<void>;
  /** Lets the stubbed build finish. */
  finish(): void;
}

/**
 * A searcher that behaves like a COLD index build: it reports itself as an
 * in-flight sweep with growing progress, and does not answer until released.
 * Deliberately not the real one — a 23MB model download would make this a
 * network test, and what is under test is the diagnostics, not the embedder.
 */
function buildingSearcher(): BuildingSearcher {
  let building: SemanticSweepStatus | null = null;
  let announceStarted = (): void => {};
  let release = (): void => {};
  const started = new Promise<void>((resolve) => {
    announceStarted = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  return {
    started,
    finish: () => release(),
    async search(query): Promise<DocResult<SemanticSearchResult>> {
      building = { workspaceId: query.workspaceId, docsSwept: 0, state: "running" };
      const tick = setInterval(() => {
        if (building !== null) building.docsSwept += 5;
      }, 5);
      announceStarted();
      try {
        await gate;
      } finally {
        clearInterval(tick);
        building = null;
      }
      return { ok: true, value: { hits: [] } };
    },
    inFlightSweeps: (): SemanticSweepStatus[] => (building === null ? [] : [{ ...building }]),
  };
}

const openHosts = new Set<Host>();

afterEach(async () => {
  for (const host of openHosts) await host.close();
  openHosts.clear();
});

async function startHost(semantic: SemanticSearcher): Promise<{
  host: Host;
  client: HostedClient;
  ws: string;
}> {
  // The diagnostics doors are operator-only on the hosted host: the test
  // caller is the operator.
  const host = await startHostedTestHost({ semantic, slowRequestMs: SLOW_MS, hostOperator: async () => true });
  openHosts.add(host);
  const ws = await host.createWorkspace("Evidence chain");
  for (let i = 0; i < DOC_COUNT; i += 1) {
    await host.seedDoc(ws, `doc-${i}.md`, `# Doc ${i}\n\nalpha beta gamma ${i}\n`);
  }
  return { host, client: host.client, ws };
}

describe("OBS-003 evidence chain (stubbed slow build)", () => {
  it("shows the build in health, and the slow search plus concurrent traffic in the records", async () => {
    const searcher = buildingSearcher();
    const { host, client, ws } = await startHost(searcher);

    // A cold build, triggered the way a user triggers it: one semantic search.
    const semanticSearch = client("POST", `/v1/workspaces/${ws}/search`, {
      query: "what did we decide about pricing",
      mode: "semantic",
    });
    await searcher.started;

    // ---- 1. Health, DURING the build ----
    const healthRes = await client("GET", "/v1/diagnostics/health");
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as Record<string, unknown>;
    const inFlight = health["in_flight"] as Record<string, unknown>[];
    expect(inFlight).toHaveLength(1);
    expect(inFlight[0]).toMatchObject({ op: "semantic_index_build", ws });
    expect(inFlight[0]!["docs_swept"]).toBeGreaterThanOrEqual(0);

    // ---- 2. Concurrent traffic, while the build is still running ----
    const concurrent = await Promise.all([
      client("POST", `/v1/workspaces/${ws}/search`, { query: "alpha", mode: "text" }),
      client("GET", `/v1/workspaces/${ws}/docs?pageSize=5`),
      client("GET", "/v1/workspaces"),
    ]);
    for (const res of concurrent) expect(res.status).toBe(200);

    // A browser beacon for the same window — the user's own side of the story.
    const beacon = await client("POST", "/v1/diagnostics/events", {
      events: [
        {
          name: "web.transport.failure",
          at: new Date().toISOString(),
          tags: { route: "/v1/workspaces/{ws}/search", kind: "aborted", elapsedMs: 12_000 },
        },
      ],
    });
    expect(beacon.status).toBe(204);

    // ---- 3. Let the build finish, then read the records ----
    // The stub's own hold, not incidental request latency, is what makes the
    // build slow: without it the search lasts only as long as the requests
    // above happen to take, which on a fast toolchain is under SLOW_MS (#1139
    // measured 19ms against 20). `started` resolved after the daemon stamped
    // the request's t0, so the recorded duration is at least this wait.
    await new Promise((resolve) => setTimeout(resolve, SLOW_MS * 3));
    searcher.finish();
    expect((await semanticSearch).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const afterHealth = (await (await client("GET", "/v1/diagnostics/health")).json()) as Record<
      string,
      unknown
    >;
    expect(afterHealth["in_flight"]).toEqual([]);
    // The counters moved: the slow search is counted, not merely stamped.
    expect((afterHealth["counters"] as Record<string, number>)["slow_requests"]).toBeGreaterThan(0);

    const page = (await (
      await client("GET", "/v1/diagnostics/records?limit=200")
    ).json()) as Records;

    const searches = page.records.filter((r) => r["route"] === "/v1/workspaces/{ws}/search");
    const slow = searches.filter((r) => r["slow"] === true);
    // The semantic search is slow-marked with a real duration…
    expect(slow.length).toBeGreaterThanOrEqual(1);
    expect(slow[0]!["duration_ms"] as number).toBeGreaterThanOrEqual(SLOW_MS);

    // …and the concurrent requests left their own records with their own
    // durations, so an agent can compare the two rather than guess.
    const concurrentRecords = page.records.filter(
      (r) =>
        r["kind"] === "request" &&
        (r["route"] === "/v1/workspaces/{ws}/docs" || r["route"] === "/v1/workspaces")
    );
    expect(concurrentRecords.length).toBeGreaterThanOrEqual(2);
    for (const record of concurrentRecords) {
      expect(typeof record["duration_ms"]).toBe("number");
      expect(typeof record["request_id"]).toBe("string");
    }

    // The browser's own account of the same window, marked as ITS claim.
    const beacons = page.records.filter((r) => r["kind"] === "client");
    expect(beacons).toHaveLength(1);
    expect(beacons[0]).toMatchObject({
      event: "web.transport.failure",
      client_asserted: true,
    });
    expect((beacons[0]!["tags"] as Record<string, unknown>)["elapsedMs"]).toBe(12_000);

    // ---- 4. Correlation is possible: every record carries a join key ----
    for (const record of page.records) {
      if (record["kind"] === "metrics" || record["kind"] === "health") continue;
      expect(typeof record["request_id"], JSON.stringify(record)).toBe("string");
    }

    void host;
  });

  it("keeps health answering while the build runs — in-memory reads only", async () => {
    const searcher = buildingSearcher();
    const { client, ws } = await startHost(searcher);

    const semanticSearch = client("POST", `/v1/workspaces/${ws}/search`, {
      query: "anything",
      mode: "semantic",
    });
    await searcher.started;

    // Ten snapshots back to back while the "build" holds. If health ever
    // touched the workspace or the ring, this is where it would show.
    const startedAt = Date.now();
    for (let i = 0; i < 10; i += 1) {
      const res = await client("GET", "/v1/diagnostics/health");
      expect(res.status).toBe(200);
    }
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeLessThan(2000);

    searcher.finish();
    await semanticSearch;
  });
});
