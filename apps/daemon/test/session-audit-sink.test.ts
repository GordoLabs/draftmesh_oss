// DENG-002: the session/auth audit sink writes security-relevant events to a
// durable append-only JSONL trail (not just a console line), keyed per
// workspace, and never throws on write failure.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createLocalSessionAuditSink } from "../src/host/session-audit-sink.js";
import { getCount, reset } from "@draftmesh/platform/obs/metrics";

describe("createLocalSessionAuditSink", () => {
  let auditDir: string;

  beforeEach(async () => {
    auditDir = await mkdtemp(join(tmpdir(), "dm-session-audit-"));
    // Counters are module-global: several cases here deliberately fail a write
    // and bump `audit.local.write_failed`, so the per-test state includes the
    // metric registry, not just the temp dir.
    reset();
  });

  afterEach(async () => {
    await rm(auditDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("appends one JSONL line per event to <ws>.jsonl with stable fields", async () => {
    const sink = createLocalSessionAuditSink({
      deviceId: "dev-123",
      auditDir,
      requestIdFactory: () => "req-1",
      now: () => "2026-06-15T00:00:00.000Z",
    });

    await sink.record("auth.login.failure", "ws-A", "unauthorized");
    await sink.record("auth.session.revoked", "ws-A");

    const lines = (await readFile(join(auditDir, "ws-A.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual({
      timestamp: "2026-06-15T00:00:00.000Z",
      action: "auth.login.failure",
      target_ref: "ws-A",
      tenant_id: null,
      principal_id: "local:dev-123",
      principal_type: "user",
      request_id: "req-1",
      result: "failure",
      reason: "unauthorized",
    });
    // success events omit `reason`
    expect(lines[1]).toMatchObject({ action: "auth.session.revoked", result: "success" });
    expect(lines[1]).not.toHaveProperty("reason");
  });

  it("keys events by workspace (separate <ws>.jsonl files)", async () => {
    const sink = createLocalSessionAuditSink({ deviceId: "dev-123", auditDir });
    await sink.record("auth.login.success", "ws-A");
    await sink.record("auth.login.success", "ws-B");

    const a = (await readFile(join(auditDir, "ws-A.jsonl"), "utf8")).trim().split("\n");
    const b = (await readFile(join(auditDir, "ws-B.jsonl"), "utf8")).trim().split("\n");
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
  });

  it("never throws on write failure (unwritable audit dir)", async () => {
    // Point the sink at a path whose parent is a file → mkdir/appendFile reject;
    // the sink must swallow it (best-effort), not throw into the request path.
    const filePath = join(auditDir, "not-a-dir");
    await (await import("node:fs/promises")).writeFile(filePath, "x");
    const sink = createLocalSessionAuditSink({ deviceId: "dev-123", auditDir: join(filePath, "audit") });
    await expect(sink.record("auth.login.success", "ws-A")).resolves.toBeUndefined();
  });

  it("rejects a blank deviceId at construction", () => {
    expect(() => createLocalSessionAuditSink({ deviceId: "  ", auditDir })).toThrow();
  });

  it("recordConflictResolved appends a doc.conflict_resolved JSONL record", async () => {
    const sink = createLocalSessionAuditSink({
      deviceId: "dev-123",
      auditDir,
      requestIdFactory: () => "req-cr-1",
      now: () => "2026-06-15T12:00:00.000Z",
    });

    await sink.recordConflictResolved("conflict-id-A", "v-next-1");

    const lines = (await readFile(join(auditDir, "conflict-resolved.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual({
      timestamp: "2026-06-15T12:00:00.000Z",
      action: "doc.conflict_resolved",
      target_ref: "conflict-id-A@v-next-1",
      tenant_id: null,
      principal_id: "local:dev-123",
      principal_type: "user",
      request_id: "req-cr-1",
      result: "success",
    });
  });

  // -------------------------------------------------------------------------
  // #309 D4: an assistant's suggestion decision. The commit already says an
  // agent wrote the version; this row is what answers "did an assistant close
  // MY suggestion", which needs the marker id and a stamped `decided_by`.
  // -------------------------------------------------------------------------

  it("recordSuggestionDecision appends a suggestion.accepted row naming the marker and the agent", async () => {
    const sink = createLocalSessionAuditSink({
      deviceId: "dev-123",
      auditDir,
      requestIdFactory: () => "req-sd-1",
      now: () => "2026-09-14T09:00:00.000Z",
    });

    await sink.recordSuggestionDecision({
      ws: "ws-A",
      path: "notes.md",
      versionId: "v-7",
      markerId: "s-42",
      decision: "accepted",
      actor: { name: "Aria — research agent", email: "agent-aria@draftmesh.agent" },
    });

    const lines = (await readFile(join(auditDir, "ws-A.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual({
      timestamp: "2026-09-14T09:00:00.000Z",
      action: "suggestion.accepted",
      // The version AND the marker: the prefix joins the doc.commit rows, the
      // suffix says which suggestion was closed.
      target_ref: "ws-A/notes.md@v-7//marker=s-42",
      tenant_id: null,
      // The operator's device, as on every local row — the ACTOR rides
      // acting_author, which is the inversion the commit sink documents.
      principal_id: "local:dev-123",
      principal_type: "user",
      request_id: "req-sd-1",
      result: "success",
      acting_author: { name: "Aria — research agent", email: "agent-aria@draftmesh.agent" },
      decided_by: "assistant",
    });
  });

  it("records a rejection as suggestion.rejected, in the same workspace file", async () => {
    const sink = createLocalSessionAuditSink({
      deviceId: "dev-123",
      auditDir,
      requestIdFactory: () => "req-sd-2",
      now: () => "2026-09-14T09:05:00.000Z",
    });

    await sink.record("auth.login.success", "ws-B");
    await sink.recordSuggestionDecision({
      ws: "ws-B",
      path: "docs/spec.md",
      versionId: "v-9",
      markerId: "s-1",
      decision: "rejected",
      // A door that could not name the agent's address still records the
      // decision — null is carried, never replaced by a plausible-looking one.
      actor: { name: "MCP agent", email: null },
    });

    const lines = (await readFile(join(auditDir, "ws-B.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({
      action: "suggestion.rejected",
      target_ref: "ws-B/docs/spec.md@v-9//marker=s-1",
      acting_author: { name: "MCP agent", email: null },
      decided_by: "assistant",
      result: "success",
    });
  });

  it("recordSuggestionDecision never throws on write failure — it bumps the metric instead", async () => {
    // The decide has ALREADY landed when this runs; a lost trail row must not
    // undo it, so the failure is a counter and nothing else.
    const filePath = join(auditDir, "not-a-dir");
    await (await import("node:fs/promises")).writeFile(filePath, "x");
    const sink = createLocalSessionAuditSink({
      deviceId: "dev-123",
      auditDir: join(filePath, "audit"),
    });
    await expect(
      sink.recordSuggestionDecision({
        ws: "ws-A",
        path: "notes.md",
        versionId: "v-1",
        markerId: "s-1",
        decision: "accepted",
        actor: { name: "Aria", email: "agent-aria@draftmesh.agent" },
      })
    ).resolves.toBeUndefined();
    expect(getCount("audit.local.write_failed")).toBe(1);
  });

  it("recordConflictResolved never throws on write failure", async () => {
    const filePath = join(auditDir, "not-a-dir");
    await (await import("node:fs/promises")).writeFile(filePath, "x");
    const sink = createLocalSessionAuditSink({ deviceId: "dev-123", auditDir: join(filePath, "audit") });
    await expect(sink.recordConflictResolved("conflict-id-A", "v-1")).resolves.toBeUndefined();
  });

});
