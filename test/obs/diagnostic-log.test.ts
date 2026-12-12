/**
 * The diagnostic sink itself (OBS-001): framing, the ring, and the three
 * disciplines that keep it from ever costing a request — serialized whole-line
 * appends, drop-don't-block, and swallow-and-count on write failure.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCount, reset } from "@draftmesh/platform/obs/metrics";
import {
  createDiagnosticLog,
  createNoopDiagnosticLog,
  type DiagnosticSink,
} from "@draftmesh/platform/obs/diagnostic-log";

let dir: string;
const cleanup: string[] = [];

beforeEach(() => {
  reset();
  dir = mkdtempSync(join(tmpdir(), "dm-diag-"));
  cleanup.push(dir);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const path of cleanup.splice(0)) {
    fs.rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function logDir(): string {
  return join(dir, "logs");
}

function readLines(): string[] {
  const names = fs
    .readdirSync(logDir())
    .filter((n) => n.startsWith("diagnostics-"))
    .sort((a, b) => Number(a.replace(/\D/gu, "")) - Number(b.replace(/\D/gu, "")));
  return names
    .flatMap((name) => readFileSync(join(logDir(), name), "utf8").split("\n"))
    .filter((line) => line !== "");
}

function requestRecord(id: string): Parameters<DiagnosticSink["append"]>[0] {
  return {
    kind: "request",
    request_id: id,
    method: "GET",
    route: "/v1/workspaces",
    ws: null,
    status: 200,
    duration_ms: 3,
  };
}

describe("createDiagnosticLog framing", () => {
  it("stamps v and ts on every record and writes one JSON object per line", async () => {
    const sink = createDiagnosticLog({ dir: logDir(), now: () => "2026-07-31T00:00:00.000Z" });
    sink.append(requestRecord("req-1"));
    sink.append({
      kind: "error",
      request_id: "req-1",
      route: "/v1/workspaces",
      label: "GET /state",
      ws: null,
      name: "Error",
      message: "boom",
      stack: "Error: boom\n    at somewhere",
    });
    await sink.close();

    const lines = readLines().map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(2);
    for (const record of lines) {
      expect(record["v"]).toBe(1);
      expect(record["ts"]).toBe("2026-07-31T00:00:00.000Z");
    }
    expect(lines[0]!["kind"]).toBe("request");
    expect(lines[1]!["kind"]).toBe("error");
    expect(lines[1]!["stack"]).toContain("at somewhere");
  });

  it("creates the log dir 0700 and the file 0600", async () => {
    const sink = createDiagnosticLog({ dir: logDir() });
    sink.append(requestRecord("req-1"));
    await sink.close();

    // umask can only REMOVE bits, so assert nothing broader than the intent is set.
    const dirMode = fs.statSync(logDir()).mode & 0o777;
    const fileMode = fs.statSync(join(logDir(), "diagnostics-1.jsonl")).mode & 0o777;
    expect(dirMode & 0o077).toBe(0);
    expect(fileMode & 0o077).toBe(0);
  });

  it("interleaves concurrent appends as whole lines", async () => {
    const sink = createDiagnosticLog({ dir: logDir() });
    for (let i = 0; i < 200; i += 1) sink.append(requestRecord(`req-${i}`));
    await sink.close();

    const lines = readLines();
    expect(lines).toHaveLength(200);
    // Every line parses on its own — the failure this guards is a torn record.
    const ids = lines.map((line) => (JSON.parse(line) as { request_id: string }).request_id);
    expect(ids[0]).toBe("req-0");
    expect(ids[199]).toBe("req-199");
  });
});

describe("the ring", () => {
  it("rotates and drops the oldest file, keeping total size bounded", async () => {
    const maxFiles = 3;
    const maxFileBytes = 400;
    const sink = createDiagnosticLog({ dir: logDir(), maxFileBytes, maxFiles });
    for (let i = 0; i < 300; i += 1) sink.append(requestRecord(`req-${i}`));
    await sink.close();

    const names = fs.readdirSync(logDir());
    expect(names.length).toBeLessThanOrEqual(maxFiles);
    const total = names.reduce((sum, n) => sum + fs.statSync(join(logDir(), n)).size, 0);
    expect(total).toBeLessThanOrEqual(maxFileBytes * maxFiles);

    // The ring keeps the NEWEST records: the last one written is still there.
    const ids = readLines().map((line) => (JSON.parse(line) as { request_id: string }).request_id);
    expect(ids).toContain("req-299");
    expect(ids).not.toContain("req-0");
  });

  it("tolerates a partial trailing line left by a crash", async () => {
    const first = createDiagnosticLog({ dir: logDir() });
    first.append(requestRecord("before-crash"));
    await first.close();

    // Simulate the crash: a record cut off mid-write, no trailing newline.
    const active = join(logDir(), "diagnostics-1.jsonl");
    writeFileSync(active, readFileSync(active, "utf8") + '{"v":1,"kind":"req', "utf8");

    const second = createDiagnosticLog({ dir: logDir() });
    second.append(requestRecord("after-reboot"));
    await second.close();

    const lines = readFileSync(active, "utf8").split("\n").filter((l) => l !== "");
    // Exactly one line is unparseable — the torn one — and the new record is
    // its own whole line rather than being glued onto it.
    const parsed = lines.map((line) => {
      try {
        return JSON.parse(line) as { request_id?: string };
      } catch {
        return null;
      }
    });
    expect(parsed.filter((p) => p === null)).toHaveLength(1);
    expect(parsed.some((p) => p?.request_id === "before-crash")).toBe(true);
    expect(parsed.some((p) => p?.request_id === "after-reboot")).toBe(true);
  });
});

/**
 * Issue #1080: client beacons are the one record kind any signed-in account
 * can mint at will. Before the quota, ~1k beacon POSTs rotated every tenant's
 * request and error records out of the shared ring.
 */
describe("the client-record quota", () => {
  function clientRecord(i: number): Parameters<DiagnosticSink["append"]>[0] {
    return {
      kind: "client",
      request_id: `beacon-${i}`,
      event: "web.connect.attempt",
      at: "2026-10-19T00:00:00.000Z",
      client_asserted: true,
      tenant_id: "org_attacker",
      principal_id: "user_attacker",
    };
  }

  it("2,000 beacon batches from one principal do not evict request records", async () => {
    // A tiny ring, so an unquota'd flood would rotate it hundreds of times
    // over; a queue large enough that the per-FILE quota (not the queue
    // bound) is what holds the line.
    const sink = createDiagnosticLog({
      dir: logDir(),
      maxFileBytes: 4096,
      maxFiles: 2,
      maxQueue: 200_000,
    });
    sink.append(requestRecord("victim-before"));
    for (let batch = 0; batch < 2000; batch += 1) {
      for (let event = 0; event < 50; event += 1) sink.append(clientRecord(batch * 50 + event));
    }
    sink.append(requestRecord("victim-after"));
    await sink.close();

    const records = readLines().map((line) => JSON.parse(line) as Record<string, unknown>);
    const ids = records.map((r) => r["request_id"]);
    expect(ids).toContain("victim-before");
    expect(ids).toContain("victim-after");
    // The flood kept a bounded share of the file and the rest was counted.
    const clientBytes = records
      .filter((r) => r["kind"] === "client")
      .reduce((sum, r) => sum + Buffer.byteLength(JSON.stringify(r)) + 1, 0);
    expect(clientBytes).toBeLessThanOrEqual(1024);
    expect(getCount("obs.beacon_quota_dropped")).toBeGreaterThan(99_000);
  });

  it("keeps half the write queue for non-client records", async () => {
    const sink = createDiagnosticLog({ dir: logDir(), maxQueue: 10 });
    for (let i = 0; i < 100; i += 1) sink.append(clientRecord(i));
    for (let i = 0; i < 5; i += 1) sink.append(requestRecord(`req-${i}`));
    await sink.close();

    const ids = readLines().map((line) => (JSON.parse(line) as { request_id: string }).request_id);
    for (let i = 0; i < 5; i += 1) expect(ids).toContain(`req-${i}`);
    expect(getCount("obs.sink_dropped")).toBe(0);
  });

  it("still writes client records within the quota", async () => {
    const sink = createDiagnosticLog({ dir: logDir() });
    for (let i = 0; i < 3; i += 1) sink.append(clientRecord(i));
    await sink.close();
    expect(readLines()).toHaveLength(3);
    expect(getCount("obs.beacon_quota_dropped")).toBe(0);
  });
});

describe("failure discipline", () => {
  it("drops rather than blocking once the queue is past its bound", async () => {
    const sink = createDiagnosticLog({ dir: logDir(), maxQueue: 5 });
    for (let i = 0; i < 500; i += 1) sink.append(requestRecord(`req-${i}`));
    await sink.close();

    expect(getCount("obs.sink_dropped")).toBeGreaterThan(0);
    // Whatever survived is intact — dropping is not corrupting.
    expect(readLines().every((line) => JSON.parse(line) !== null)).toBe(true);
  });

  it("swallows a write failure, warns once, and counts it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // A FILE where the log dir should be: mkdir fails on every write.
    writeFileSync(logDir(), "not a directory", "utf8");

    const sink = createDiagnosticLog({ dir: logDir() });
    expect(() => {
      for (let i = 0; i < 5; i += 1) sink.append(requestRecord(`req-${i}`));
    }).not.toThrow();
    await sink.close();

    expect(getCount("obs.sink_write_failed")).toBe(5);
    // ONE console line, however many failures — a broken disk must not become
    // a log flood of its own.
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("never records anything about its own writes", async () => {
    const sink = createDiagnosticLog({ dir: logDir() });
    sink.append(requestRecord("req-1"));
    await sink.close();

    const kinds = readLines().map((line) => (JSON.parse(line) as { kind: string }).kind);
    expect(kinds).toEqual(["request"]);
  });

  it("drops records appended after close", async () => {
    const sink = createDiagnosticLog({ dir: logDir() });
    sink.append(requestRecord("req-1"));
    await sink.close();
    sink.append(requestRecord("req-2"));
    await sink.close();

    expect(readLines()).toHaveLength(1);
  });
});

describe("createNoopDiagnosticLog", () => {
  it("accepts records and closes without touching the disk", async () => {
    const sink = createNoopDiagnosticLog();
    sink.append(requestRecord("req-1"));
    await sink.close();
    expect(fs.existsSync(logDir())).toBe(false);
  });
});
