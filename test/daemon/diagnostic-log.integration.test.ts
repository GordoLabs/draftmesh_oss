/**
 * The diagnostic log against the hosted host (OBS-001).
 *
 * Three things only an integration can answer: that EVERY request leaves
 * exactly one record with the right template and status, that a handler throw
 * lands as an error record joined to its request by id, and that nothing a
 * caller supplied — query text, document content, bearer token, document path
 * — survives anywhere in the file.
 */
import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SemanticSearcher, SemanticSearchResult } from "@draftmesh/engine/docs/search";
import type { DocResult } from "@draftmesh/engine/docs/doc-store";
import { startHostedTestHost, type HostedClient, type HostedTestHost } from "./hosted-helpers.js";

type Host = HostedTestHost;

const SLOW_MS = 20;
/** Comfortably past SLOW_MS without making the suite wait. */
const STALL_MS = 80;

interface ControlledSearcher extends SemanticSearcher {
  mode: "stall" | "throw";
}

/**
 * A searcher whose behavior the test picks. Deliberately NOT the real one:
 * loading a 23MB model would make this a network test, and the route only
 * needs a seam that is slow on demand or throws on demand.
 */
function controlledSearcher(): ControlledSearcher {
  const searcher: ControlledSearcher = {
    mode: "stall",
    async search(): Promise<DocResult<SemanticSearchResult>> {
      if (searcher.mode === "throw") {
        throw new Error("embedder exploded");
      }
      await new Promise((resolve) => setTimeout(resolve, STALL_MS));
      return { ok: true, value: { hits: [] } };
    },
  };
  return searcher;
}

const openHosts = new Set<Host>();
const tempDirs: string[] = [];

afterEach(async () => {
  for (const host of openHosts) await host.close();
  openHosts.clear();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** Close and flush. The log is only complete once the sink has drained. */
async function flush(host: Host): Promise<void> {
  openHosts.delete(host);
  await host.close();
}

/** Read the whole ring, oldest file first. `close()` has flushed it. */
function readRecords(host: Host): Record<string, unknown>[] {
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
  return fs
    .readdirSync(host.logsDir)
    .map((name) => fs.readFileSync(join(host.logsDir, name), "utf8"))
    .join("");
}

async function startHost(searcher?: SemanticSearcher): Promise<{
  host: Host;
  client: HostedClient;
  ws: string;
}> {
  // Our own stateDir, so `close()` (which flushes the sink) leaves the log
  // in place for the assertions; removed in afterEach.
  const stateDir = mkdtempSync(join(tmpdir(), "dm-obs-log-"));
  tempDirs.push(stateDir);
  const host = await startHostedTestHost({
    stateDir,
    slowRequestMs: SLOW_MS,
    ...(searcher !== undefined ? { semantic: searcher } : {}),
  });
  openHosts.add(host);

  // Created through the HARNESS, not POST /v1/workspaces: setup must not put
  // a record in the log the assertions then have to subtract.
  const ws = await host.createWorkspace();

  return { host, client: host.client, ws };
}

describe("every request leaves one record", () => {
  it("records a fast 200, a 404, and a slow request with the right templates", async () => {
    const { host, client, ws } = await startHost(controlledSearcher());

    const fast = await client("GET", "/v1/workspaces");
    expect(fast.status).toBe(200);

    const missing = await client("GET", `/v1/workspaces/${ws}/docs/notes/absent.md`);
    expect(missing.status).toBe(404);

    const slow = await client("POST", `/v1/workspaces/${ws}/search`, {
      query: "anything",
      mode: "semantic",
    });
    expect(slow.status).toBe(200);

    await flush(host);
    const requests = readRecords(host).filter((r) => r["kind"] === "request");
    expect(requests).toHaveLength(3);

    expect(requests[0]).toMatchObject({
      v: 1,
      method: "GET",
      route: "/v1/workspaces",
      ws: null,
      status: 200,
    });
    expect(requests[1]).toMatchObject({
      method: "GET",
      // The document path is truncated away — a template, never a resource.
      route: "/v1/workspaces/{ws}/docs/*",
      ws,
      status: 404,
    });
    expect(requests[2]).toMatchObject({
      method: "POST",
      route: "/v1/workspaces/{ws}/search",
      ws,
      status: 200,
      slow: true,
    });

    // Only the stalled one is marked slow, and durations are real.
    expect(requests[0]!["slow"]).toBeUndefined();
    expect(requests[1]!["slow"]).toBeUndefined();
    expect(requests[2]!["duration_ms"] as number).toBeGreaterThanOrEqual(STALL_MS);
    for (const request of requests) {
      expect(typeof request["duration_ms"]).toBe("number");
      expect(typeof request["request_id"]).toBe("string");
      expect(request["ts"]).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
    }
  });

  it("stamps the record's id on the response as x-request-id", async () => {
    const { host, client } = await startHost();

    const res = await client("GET", "/v1/workspaces");
    const header = res.headers.get("x-request-id");
    expect(header).toBeTruthy();

    await flush(host);
    const requests = readRecords(host).filter((r) => r["kind"] === "request");
    expect(requests.map((r) => r["request_id"])).toContain(header);
  });

  it("records a connection the client abandoned as aborted, exactly once", async () => {
    const { host, ws } = await startHost(controlledSearcher());

    const controller = new AbortController();
    const inFlight = fetch(`${host.base}/v1/workspaces/${ws}/search`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${host.token}`,
        origin: host.allowedOrigin,
        "content-type": "application/json",
      },
      body: JSON.stringify({ query: "anything", mode: "semantic" }),
      signal: controller.signal,
    });
    // Leave before the stalled handler answers.
    setTimeout(() => controller.abort(), STALL_MS / 4);
    await expect(inFlight).rejects.toThrow();
    // Let the handler run to completion behind the closed socket.
    await new Promise((resolve) => setTimeout(resolve, STALL_MS * 2));

    await flush(host);
    const search = readRecords(host).filter((r) => r["route"] === "/v1/workspaces/{ws}/search");
    // One record, not two: the abandoned handler's later `respond` must not
    // file a second one for a response nobody received.
    expect(search).toHaveLength(1);
    expect(search[0]).toMatchObject({ kind: "request", status: "aborted", ws });
  });

  it("logs ws: null for a route that names no workspace", async () => {
    const { host, client } = await startHost();
    await client("GET", "/v1/identity");
    await flush(host);

    const identity = readRecords(host).find((r) => r["route"] === "/v1/identity");
    expect(identity).toMatchObject({ kind: "request", ws: null, status: 200 });
  });
});

describe("server errors carry their cause", () => {
  it("writes an error record with the stack, sharing the request's id", async () => {
    const searcher = controlledSearcher();
    searcher.mode = "throw";
    const { host, client, ws } = await startHost(searcher);

    const res = await client("POST", `/v1/workspaces/${ws}/search`, {
      query: "anything",
      mode: "semantic",
    });
    expect(res.status).toBe(500);
    const requestId = res.headers.get("x-request-id");

    await flush(host);
    const records = readRecords(host);
    const error = records.find((r) => r["kind"] === "error");
    expect(error).toMatchObject({
      v: 1,
      kind: "error",
      name: "Error",
      message: "embedder exploded",
      route: "/v1/workspaces/{ws}/search",
      label: "POST /search",
      ws,
      request_id: requestId,
    });
    expect(error!["stack"]).toContain("embedder exploded");

    // The join key: the 500's own request record carries the same id.
    const request = records.find((r) => r["kind"] === "request" && r["status"] === 500);
    expect(request!["request_id"]).toBe(requestId);
  });
});

describe("health sampling is wired into the running daemon", () => {
  it("writes boot, interval and shutdown samples through composeHost", async () => {
    // `composeHost` — the one composition the cloud entrypoint boots
    // (src/cloud-main.ts via composeCloudHost) — owns the sampler. This is the
    // only test that proves the production wiring and the
    // flush-after-final-sample order.
    const stateDir = mkdtempSync(join(tmpdir(), "dm-obs-run-"));
    tempDirs.push(stateDir);

    const host = await startHostedTestHost({ stateDir, healthSampleIntervalMs: 25 });
    await new Promise((resolve) => setTimeout(resolve, 90));
    await host.close();

    const logsDir = join(stateDir, "logs");
    const records = fs
      .readdirSync(logsDir)
      .flatMap((name) => fs.readFileSync(join(logsDir, name), "utf8").split("\n"))
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    const events = records.filter((r) => r["kind"] === "health").map((r) => r["event"]);
    expect(events[0]).toBe("boot");
    expect(events).toContain("interval");
    // The shutdown sample is written BEFORE the sink drains — an ordering the
    // close path has to get right or the last sample is silently lost.
    expect(events[events.length - 1]).toBe("shutdown");

    // Every health sample is paired with its metrics record.
    expect(records.filter((r) => r["kind"] === "metrics")).toHaveLength(events.length);

    const boot = records.find((r) => r["kind"] === "health")!;
    expect(boot).toMatchObject({ v: 1, in_flight: [] });
    expect(boot["rss_bytes"]).toBeGreaterThan(0);
    expect(typeof boot["loop_delay_max_ms"]).toBe("number");
    expect(typeof boot["uptime_s"]).toBe("number");
  });
});

describe("no content in the log", () => {
  it("holds no query text, document content, document path, or bearer token", async () => {
    const searcher = controlledSearcher();
    const { host, client, ws } = await startHost(searcher);

    const SENTINELS = {
      query: "zzsentinelqueryzz",
      content: "zzsentinelcontentzz",
      docPath: "zzsentinelpathzz.md",
      token: "zzsentineltokenzz",
    };

    // A save whose PATH and CONTENT are both sentinels.
    const saved = await client("PUT", `/v1/workspaces/${ws}/docs/${SENTINELS.docPath}`, {
      content: `# heading\n\n${SENTINELS.content}\n`,
      baseVersionId: "",
    });
    expect(saved.status).toBe(200);

    // A search whose query text is a sentinel.
    await client("POST", `/v1/workspaces/${ws}/search`, {
      query: SENTINELS.query,
      mode: "text",
    });

    // A request bearing a sentinel credential — the 401 must not log it.
    const rejected = await client("GET", "/v1/workspaces", undefined, {
      token: SENTINELS.token,
    });
    expect(rejected.status).toBeGreaterThanOrEqual(400);

    await flush(host);
    const log = rawLog(host);
    expect(log).not.toBe("");
    for (const [label, sentinel] of Object.entries(SENTINELS)) {
      expect(log, `${label} sentinel leaked into the diagnostic log`).not.toContain(sentinel);
    }
  });
});
